"""Personal AI OS dashboard plugin: backend routes.

Mounted by the Hermes dashboard at /api/plugins/pai-os/ (behind the dashboard's auth gate).

Data source is the CANONICAL registry of the Personal AI OS (HERMES_RUNTIME_POLICY v2):
    $HERMES_HOME/personal-ai-os/registry.sqlite3   (override: PAI_REGISTRY)
It is opened READ-ONLY here. Every write goes through the registry's own controlled writer (registry.py); this
module never writes the database itself. Tasks are not handled here: the frontend reads them from the built-in
Kanban plugin API.

$HERMES_HOME/pai/config.json (override: PAI_DATA_DIR) only holds display settings (agent labels/colours, the
user's Kanban assignee ids, goal labels).
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter()

ZONE = ZoneInfo("Europe/Podgorica")
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")
MAX_CONFIG_BYTES = 256 * 1024
# Kinds shown by the dashboard. opportunity/document/suggestion exist only once the writer supports them.
LIST_KINDS = ("goal", "project", "decision", "policy", "opportunity", "document", "suggestion")
STATUS_KINDS = {"opportunity": {"nova", "sacuvana", "uradu", "odbacena"}, "suggestion": {"nova", "prihvacena", "odbacena", "kasnije"}}


def _hermes_home() -> Path:
    return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes")).expanduser()


def data_dir() -> Path:
    """Display-settings folder: PAI_DATA_DIR, else $HERMES_HOME/pai."""
    raw = os.environ.get("PAI_DATA_DIR")
    return Path(raw).expanduser().resolve() if raw else (_hermes_home() / "pai").resolve()


def registry_path() -> Path:
    raw = os.environ.get("PAI_REGISTRY")
    return Path(raw).expanduser().resolve() if raw else (_hermes_home() / "personal-ai-os" / "registry.sqlite3").resolve()


def _read_config() -> dict[str, Any]:
    path = data_dir() / "config.json"
    if not path.is_file():
        return {}
    if path.stat().st_size > MAX_CONFIG_BYTES:
        raise HTTPException(status_code=413, detail="config.json is too large")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=500, detail=f"config.json is not valid JSON: {exc.msg} (line {exc.lineno})") from exc
    return value if isinstance(value, dict) else {}


def _ro_connect() -> sqlite3.Connection:
    path = registry_path()
    if not path.is_file():
        raise FileNotFoundError(str(path))
    con = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)
    con.row_factory = sqlite3.Row
    return con


def _tables(con: sqlite3.Connection) -> set[str]:
    return {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _loads(text: str) -> Any:
    try:
        return json.loads(text)
    except (TypeError, json.JSONDecodeError):
        return {}


def _entity_row(r: sqlite3.Row, with_body: bool) -> dict[str, Any]:
    data = _loads(r["payload"])
    if not isinstance(data, dict):
        data = {"value": data}
    if not with_body and r["kind"] in ("document", "project"):
        data = {k: v for k, v in data.items() if k != "body"}
    return {"id": r["id"], "kind": r["kind"], "status": r["status"], "version": r["version"], "source": r["source"], "updated_at": r["updated_at"], "data": data}


def _daily(con: sqlite3.Connection, tables: set[str]) -> dict[str, Any]:
    """Latest morning plan (A-02) and 17:00 next step (A-04) the cron jobs recorded locally, plus delivery state."""
    today = datetime.now(ZONE).date().isoformat()
    out: dict[str, Any] = {"today": today, "plan": None, "next_step": None}
    if "pai_cron_local" not in tables:
        return out
    for job, key in (("A-02", "plan"), ("A-04", "next_step")):
        r = con.execute("SELECT day, state, payload, updated_at FROM pai_cron_local WHERE job=? AND day<=? ORDER BY day DESC LIMIT 1", (job, today)).fetchone()
        if r:
            delivered = None
            if "pai_daily_delivery" in tables:
                d = con.execute("SELECT state FROM pai_daily_delivery WHERE job=? AND day=?", (job, r["day"])).fetchone()
                delivered = d["state"] if d else None
            out[key] = {"day": r["day"], "state": r["state"], "updated_at": r["updated_at"], "delivery": delivered, "data": _loads(r["payload"])}
    # A plan the Chief made with the user in chat (pai_day_plan) wins over the older fixed A-02 plan.
    if "pai_day_plan" in tables:
        r = con.execute("SELECT day, version, updated_at, payload FROM pai_day_plan WHERE day<=? ORDER BY day DESC LIMIT 1", (today,)).fetchone()
        if r and (out["plan"] is None or r["day"] >= out["plan"]["day"]):
            data = _loads(r["payload"])
            out["plan"] = {"day": r["day"], "state": "chat", "updated_at": r["updated_at"], "delivery": None, "version": r["version"], "data": data}
            if isinstance(data, dict) and data.get("next_step"):
                out["next_step"] = {"day": r["day"], "state": "chat", "updated_at": r["updated_at"], "delivery": None, "data": {"text": data["next_step"]}}
    out["day_status"] = None
    if "pai_day" in tables:
        r = con.execute("SELECT status FROM pai_day WHERE day=?", (today,)).fetchone()
        out["day_status"] = r["status"] if r else None
    return out


def _checkins(con: sqlite3.Connection, tables: set[str], limit: int = 14) -> list[dict[str, Any]]:
    if "checkin" not in tables:
        return []
    days = [dict(r) for r in con.execute("SELECT day, status, updated_at FROM checkin ORDER BY day DESC LIMIT ?", (limit,))]
    if days and "answer" in tables:
        for d in days:
            d["answers"] = {str(r["question"]): r["body"] for r in con.execute("SELECT question, body FROM answer WHERE day=? ORDER BY question", (d["day"],))}
    return days


def _summary() -> dict[str, Any]:
    result: dict[str, Any] = {"registry": str(registry_path()), "registryError": "", "config": _read_config(), "writerSupportsStatus": _writer() is not None}
    for kind in LIST_KINDS:
        result[kind + "s"] = []
    result.update(daily=None, checkins=[], profile=None)
    try:
        with closing(_ro_connect()) as con:
            tables = _tables(con)
            if "entity" in tables:
                rows = con.execute(f"SELECT kind,id,source,status,version,updated_at,payload FROM entity WHERE kind IN ({','.join('?' * len(LIST_KINDS))}) ORDER BY id", LIST_KINDS)
                for r in rows:
                    result[r["kind"] + "s"].append(_entity_row(r, with_body=False))
                p = con.execute("SELECT payload FROM entity WHERE kind='profile' ORDER BY id LIMIT 1").fetchone()
                if p:
                    prof = _loads(p["payload"])
                    result["profile"] = {"name": prof.get("name"), "timezone": prof.get("timezone")} if isinstance(prof, dict) else None
            result["daily"] = _daily(con, tables)
            result["checkins"] = _checkins(con, tables)
    except FileNotFoundError as exc:
        result["registryError"] = f"Kanonska evidencija nije pronađena: {exc}"
    except sqlite3.Error as exc:
        result["registryError"] = f"Evidencija nije pročitana: {exc}"
    result["documents"].sort(key=lambda d: str(d["data"].get("date") or d["updated_at"]), reverse=True)
    return result


@router.get("/summary")
async def summary() -> dict[str, Any]:
    return await asyncio.to_thread(_summary)


def _get_entity(kind: str, entity_id: str) -> dict[str, Any] | None:
    with closing(_ro_connect()) as con:
        r = con.execute("SELECT kind,id,source,status,version,updated_at,payload FROM entity WHERE kind=? AND id=?", (kind, entity_id)).fetchone()
        return _entity_row(r, with_body=True) if r else None


@router.get("/entity/{kind}/{entity_id}")
async def get_entity(kind: str, entity_id: str) -> dict[str, Any]:
    if kind not in LIST_KINDS or not ID_RE.match(entity_id):
        raise HTTPException(status_code=400, detail="Invalid kind or id")
    try:
        item = await asyncio.to_thread(_get_entity, kind, entity_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="Kanonska evidencija nije pronađena") from exc
    if item is None:
        raise HTTPException(status_code=404, detail="Not found")
    return item


# ---------------------------------------------------------------------------------------------------------------
# Writes: delegated to the registry's controlled writer (registry.py next to the database). Until that writer
# provides set_entity_status(path, kind, id, status, actor), status changes are refused (409) instead of being
# written any other way.
# ---------------------------------------------------------------------------------------------------------------
_writer_cache: dict[str, Any] = {}


def _writer():
    """The registry's writer module if it offers set_entity_status; reloaded only when registry.py changes."""
    path = registry_path().with_name("registry.py")
    try:
        stamp = (str(path), path.stat().st_mtime_ns)
    except OSError:
        return None
    if _writer_cache.get("stamp") == stamp:
        return _writer_cache.get("module")
    module = None
    try:
        spec = importlib.util.spec_from_file_location("pai_registry_writer", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)  # type: ignore[union-attr]
        module = mod if callable(getattr(mod, "set_entity_status", None)) else None
    except Exception:  # noqa: BLE001 - a broken writer must not take the dashboard down
        module = None
    _writer_cache.update(stamp=stamp, module=module)
    return module


class StatusBody(BaseModel):
    status: str


async def _set_status(kind: str, entity_id: str, status: str) -> dict[str, Any]:
    if not ID_RE.match(entity_id):
        raise HTTPException(status_code=400, detail="Invalid id")
    if status not in STATUS_KINDS[kind]:
        raise HTTPException(status_code=400, detail=f"Status must be one of: {', '.join(sorted(STATUS_KINDS[kind]))}")
    writer = await asyncio.to_thread(_writer)
    if writer is None:
        raise HTTPException(status_code=409, detail="Upis je zaključan: kontrolisani writer evidencije još nema set_entity_status.")
    try:
        await asyncio.to_thread(writer.set_entity_status, registry_path(), kind, entity_id, status, "user:dashboard")
    except (KeyError, LookupError) as exc:
        raise HTTPException(status_code=404, detail="Not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"item": await asyncio.to_thread(_get_entity, kind, entity_id)}


@router.post("/opportunities/{opp_id}")
async def set_opportunity_status(opp_id: str, body: StatusBody) -> dict[str, Any]:
    return await _set_status("opportunity", opp_id, body.status)


@router.post("/suggestions/{suggestion_id}")
async def set_suggestion_status(suggestion_id: str, body: StatusBody) -> dict[str, Any]:
    return await _set_status("suggestion", suggestion_id, body.status)
