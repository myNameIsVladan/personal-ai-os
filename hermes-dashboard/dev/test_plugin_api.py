"""Tests for plugin_api.py against a throwaway registry built by registry_fixture.py.

    python -m venv .venv && .venv/Scripts/pip install fastapi httpx
    .venv/Scripts/python hermes-dashboard/dev/test_plugin_api.py
"""

import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from registry_fixture import build  # noqa: E402

PLUGIN = HERE.parent / "plugin" / "pai-os" / "dashboard" / "plugin_api.py"
failures = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  ({detail})" if detail and not cond else ""))
    if not cond:
        failures.append(name)


def client(registry: Path, data: Path):
    os.environ["PAI_REGISTRY"] = str(registry)
    os.environ["PAI_DATA_DIR"] = str(data)
    spec = importlib.util.spec_from_file_location(f"pai_plugin_api_{registry.parent.name}", PLUGIN)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    app = FastAPI()
    app.include_router(mod.router, prefix="/api/plugins/pai-os")
    return TestClient(app), mod


def snapshot(db: Path):
    with closing(sqlite3.connect(db)) as c:
        return c.execute("SELECT kind,id,status,version,payload FROM entity ORDER BY id").fetchall(), c.execute("SELECT COUNT(*) FROM event").fetchone()[0]


with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    data = tmp / "pai"
    data.mkdir()
    (data / "config.json").write_text(json.dumps({"userName": "Vladan", "userAssignees": ["user"]}), encoding="utf-8")

    # --- read-only registry, no writer -------------------------------------------------------------
    db = build(tmp / "ro")
    before = snapshot(db)
    c, mod = client(db, data)
    r = c.get("/api/plugins/pai-os/summary")
    s = r.json()
    check("summary 200", r.status_code == 200, r.text[:300])
    check("no registry error", s["registryError"] == "", s["registryError"])
    check("goals from registry", [g["id"] for g in s["goals"]] == ["G-01", "G-02", "G-03"])
    check("projects without body in list", s["projects"] and all("body" not in p["data"] for p in s["projects"]))
    check("decisions + policy", len(s["decisions"]) == 2 and s["policys"][0]["data"]["minutes"] == [80, 25, 15])
    check("opportunities/suggestions/documents", (len(s["opportunitys"]), len(s["suggestions"]), len(s["documents"])) == (2, 1, 1))
    check("daily plan has 3 priorities", len(s["daily"]["plan"]["data"]["priorities"]) == 3)
    check("daily delivery state", s["daily"]["plan"]["delivery"] == "sent")
    check("next step from A-04", "PRJ-01" in s["daily"]["next_step"]["data"]["text"])
    check("checkins newest first with answers", [d["day"] for d in s["checkins"]] == ["2026-11-28", "2026-11-27"] and s["checkins"][0]["answers"]["3"] == "5h")
    check("profile name only", s["profile"] == {"name": "Vladan", "timezone": "Europe/Podgorica"})
    check("config passed through", s["config"]["userAssignees"] == ["user"])
    check("writer not available", s["writerSupportsStatus"] is False)

    r = c.get("/api/plugins/pai-os/entity/document/DOC-001")
    check("document detail has body", r.status_code == 200 and "Sažetak" in r.json()["data"]["body"])
    r = c.get("/api/plugins/pai-os/entity/project/PRJ-01")
    check("project detail has body", r.status_code == 200 and "brief" in r.json()["data"]["body"])
    check("unknown kind rejected", c.get("/api/plugins/pai-os/entity/memory/M-01").status_code == 400)
    check("bad id rejected", c.get("/api/plugins/pai-os/entity/document/..%2Fx").status_code in (400, 404))
    check("missing entity 404", c.get("/api/plugins/pai-os/entity/document/NOPE").status_code == 404)

    r = c.post("/api/plugins/pai-os/opportunities/O-001", json={"status": "sacuvana"})
    check("write refused without writer (409)", r.status_code == 409, r.text)
    check("invalid status rejected first", c.post("/api/plugins/pai-os/opportunities/O-001", json={"status": "x"}).status_code == 400)
    check("registry unchanged by reads and refused writes", snapshot(db) == before)

    # --- with the controlled writer present ----------------------------------------------------------
    db2 = build(tmp / "rw", with_writer=True)
    c2, _ = client(db2, data)
    check("writer detected", c2.get("/api/plugins/pai-os/summary").json()["writerSupportsStatus"] is True)
    r = c2.post("/api/plugins/pai-os/opportunities/O-001", json={"status": "sacuvana"})
    check("status write via writer", r.status_code == 200 and r.json()["item"]["status"] == "sacuvana" and r.json()["item"]["version"] == 2, r.text)
    rows, events = snapshot(db2)
    check("writer logged an event", events == 1)
    check("suggestion status via writer", c2.post("/api/plugins/pai-os/suggestions/S-001", json={"status": "kasnije"}).json()["item"]["status"] == "kasnije")
    check("unknown entity via writer 404", c2.post("/api/plugins/pai-os/opportunities/O-999", json={"status": "nova"}).status_code == 404)

    # --- plan made in chat (pai_day_plan) wins over the fixed A-02 plan ----------------------------
    from datetime import datetime as _dt
    from zoneinfo import ZoneInfo as _Z
    today = _dt.now(_Z("Europe/Podgorica")).date().isoformat()
    with closing(sqlite3.connect(db2)) as con, con:
        con.executescript("CREATE TABLE pai_day_plan (day TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT NOT NULL, payload TEXT NOT NULL);"
                          "CREATE TABLE pai_day (day TEXT PRIMARY KEY, status TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL);")
        con.execute("INSERT INTO pai_day_plan VALUES (?,1,'t',?)", (today, json.dumps({"priorities": [{"title": "Iz razgovora", "minutes": 80}], "next_step": "Korak iz razgovora"})))
        con.execute("INSERT INTO pai_day VALUES (?, 'started', 't', 't')", (today,))
    d = c2.get("/api/plugins/pai-os/summary").json()["daily"]
    check("chat plan preferred", d["plan"]["state"] == "chat" and d["plan"]["data"]["priorities"][0]["title"] == "Iz razgovora")
    check("chat next step preferred", d["next_step"]["data"]["text"] == "Korak iz razgovora")
    check("day status exposed", d["day_status"] == "started")

    # --- missing registry ---------------------------------------------------------------------------
    c3, _ = client(tmp / "none" / "registry.sqlite3", data)
    r = c3.get("/api/plugins/pai-os/summary")
    check("missing registry → 200 with clear error", r.status_code == 200 and "nije pronađena" in r.json()["registryError"], r.text[:200])

    # --- default paths from HERMES_HOME ---------------------------------------------------------------
    os.environ.pop("PAI_REGISTRY"); os.environ.pop("PAI_DATA_DIR")
    os.environ["HERMES_HOME"] = str(tmp / "hh")
    check("registry default = $HERMES_HOME/personal-ai-os/registry.sqlite3", mod.registry_path() == (tmp / "hh" / "personal-ai-os" / "registry.sqlite3").resolve())
    check("config default = $HERMES_HOME/pai", mod.data_dir() == (tmp / "hh" / "pai").resolve())

print()
print("ALL PASSED" if not failures else f"{len(failures)} FAILED: {failures}")
sys.exit(1 if failures else 0)
