"""Personal AI OS dashboard plugin: backend routes.

Mounted by the Hermes dashboard at /api/plugins/pai-os/ (behind the dashboard's auth gate).

Serves the shared files the agents write (briefs/reports, opportunities, suggestions, today's rhythm) from
PAI_DATA_DIR (default ~/.hermes/pai). Tasks are NOT handled here: the frontend reads them from the built-in
Kanban plugin API (/api/plugins/kanban/...).

Safety:
- Only files inside PAI_DATA_DIR are read; ids are validated with a strict regex (no path traversal).
- The only writes are status changes on opportunities/suggestions, done atomically (temp file + os.replace).
- No shell commands, no network calls, no secrets.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter()

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")
MAX_FILE_BYTES = 2 * 1024 * 1024
OPPORTUNITY_STATUSES = {"nova", "sacuvana", "uradu", "odbacena"}
SUGGESTION_STATUSES = {"nova", "prihvacena", "odbacena", "kasnije"}
_write_lock = asyncio.Lock()


def data_dir() -> Path:
    """PAI_DATA_DIR, else $HERMES_HOME/pai (Docker installs use HERMES_HOME=/opt/data), else ~/.hermes/pai."""
    raw = os.environ.get("PAI_DATA_DIR")
    if not raw:
        home = os.environ.get("HERMES_HOME")
        raw = str(Path(home) / "pai") if home else str(Path.home() / ".hermes" / "pai")
    return Path(raw).expanduser().resolve()


def _safe_path(*parts: str) -> Path:
    base = data_dir()
    path = base.joinpath(*parts).resolve()
    if base != path and base not in path.parents:
        raise HTTPException(status_code=400, detail="Invalid path")
    return path


def _read_text(path: Path) -> str | None:
    if not path.is_file():
        return None
    if path.stat().st_size > MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail=f"{path.name} is too large")
    return path.read_text(encoding="utf-8")


def _read_json(name: str, default: Any) -> Any:
    text = _read_text(_safe_path(name))
    if text is None:
        return default
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=500, detail=f"{name} is not valid JSON: {exc.msg} (line {exc.lineno})") from exc


def _write_json(name: str, value: Any) -> None:
    target = _safe_path(name)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(value, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp, target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def _parse_doc(path: Path, with_body: bool) -> dict[str, Any] | None:
    """Markdown file with an optional front-matter block delimited by '---' lines (simple key: value pairs)."""
    text = _read_text(path)
    if text is None:
        return None
    meta: dict[str, Any] = {}
    body = text
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            for line in text[3:end].strip().splitlines():
                if ":" in line:
                    key, value = line.split(":", 1)
                    meta[key.strip()] = value.strip().strip('"')
            body = text[end + 4 :].lstrip("\n")
    meta.setdefault("id", path.stem)
    meta.setdefault("title", path.stem)
    meta.setdefault("type", "Dokument")
    if not meta.get("date"):
        meta["date"] = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).isoformat(timespec="minutes")
    if with_body:
        meta["body"] = body
    return meta


def _list_docs() -> list[dict[str, Any]]:
    folder = _safe_path("docs")
    if not folder.is_dir():
        return []
    docs = []
    for path in sorted(folder.glob("*.md")):
        if ID_RE.match(path.stem):
            doc = _parse_doc(path, with_body=False)
            if doc:
                docs.append(doc)
    docs.sort(key=lambda d: str(d.get("date", "")), reverse=True)
    return docs


def _items(name: str) -> list[dict[str, Any]]:
    value = _read_json(name, {"items": []})
    items = value.get("items") if isinstance(value, dict) else value
    return [i for i in (items or []) if isinstance(i, dict)]


def _summary() -> dict[str, Any]:
    return {
        "dataDir": str(data_dir()),
        "config": _read_json("config.json", {}),
        "today": _read_json("today.json", None),
        "opportunities": _items("opportunities.json"),
        "suggestions": _items("suggestions.json"),
        "docs": _list_docs(),
    }


@router.get("/summary")
async def summary() -> dict[str, Any]:
    return await asyncio.to_thread(_summary)


@router.get("/docs/{doc_id}")
async def get_doc(doc_id: str) -> dict[str, Any]:
    if not ID_RE.match(doc_id):
        raise HTTPException(status_code=400, detail="Invalid document id")
    doc = await asyncio.to_thread(_parse_doc, _safe_path("docs", f"{doc_id}.md"), True)
    if doc is None:
        raise HTTPException(status_code=404, detail="Document not found")
    return doc


class StatusBody(BaseModel):
    status: str


async def _set_status(file: str, item_id: str, status: str, allowed: set[str]) -> dict[str, Any]:
    if not ID_RE.match(item_id):
        raise HTTPException(status_code=400, detail="Invalid id")
    if status not in allowed:
        raise HTTPException(status_code=400, detail=f"Status must be one of: {', '.join(sorted(allowed))}")

    def update() -> dict[str, Any]:
        raw = _read_json(file, {"items": []})
        items = raw.get("items", []) if isinstance(raw, dict) else raw
        for item in items:
            if isinstance(item, dict) and item.get("id") == item_id:
                item["status"] = status
                item["statusChangedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
                _write_json(file, raw if isinstance(raw, dict) else {"items": items})
                return item
        raise HTTPException(status_code=404, detail="Item not found")

    async with _write_lock:
        return await asyncio.to_thread(update)


@router.post("/opportunities/{opp_id}")
async def set_opportunity_status(opp_id: str, body: StatusBody) -> dict[str, Any]:
    return {"item": await _set_status("opportunities.json", opp_id, body.status, OPPORTUNITY_STATUSES)}


@router.post("/suggestions/{suggestion_id}")
async def set_suggestion_status(suggestion_id: str, body: StatusBody) -> dict[str, Any]:
    return {"item": await _set_status("suggestions.json", suggestion_id, body.status, SUGGESTION_STATUSES)}
