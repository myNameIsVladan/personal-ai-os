"""Tests for plugin_api.py, run against a temporary copy of example-data.

    python -m venv .venv && .venv/Scripts/pip install fastapi httpx
    .venv/Scripts/python hermes-dashboard/dev/test_plugin_api.py
"""

import importlib.util
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent / "plugin" / "pai-os" / "dashboard" / "plugin_api.py"
EXAMPLE = HERE.parent / "example-data" / "pai"


def load_client(data_dir: Path) -> TestClient:
    os.environ["PAI_DATA_DIR"] = str(data_dir)
    spec = importlib.util.spec_from_file_location("pai_plugin_api", PLUGIN)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    app = FastAPI()
    app.include_router(mod.router, prefix="/api/plugins/pai-os")
    return TestClient(app)


failures = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  ({detail})" if detail and not cond else ""))
    if not cond:
        failures.append(name)


with tempfile.TemporaryDirectory() as tmp:
    data = Path(tmp) / "pai"
    shutil.copytree(EXAMPLE, data)
    (Path(tmp) / "secret.txt").write_text("do-not-leak", encoding="utf-8")
    c = load_client(data)

    r = c.get("/api/plugins/pai-os/summary")
    s = r.json()
    check("summary 200", r.status_code == 200, r.text[:200])
    check("summary has 6 opportunities", len(s["opportunities"]) == 6)
    check("summary has 3 suggestions", len(s["suggestions"]) == 3)
    check("summary docs sorted newest first", [d["id"] for d in s["docs"]] == ["D-01", "D-03", "D-02"], [d["id"] for d in s["docs"]])
    check("docs list has no body", all("body" not in d for d in s["docs"]))
    check("config loaded", s["config"]["userName"] == "Vladan")

    r = c.get("/api/plugins/pai-os/docs/D-01")
    check("doc 200 with front matter", r.status_code == 200 and r.json()["type"] == "Izvještaj" and r.json()["task"] == "t_env")
    check("doc body excludes front matter", not r.json()["body"].startswith("---"))
    check("missing doc 404", c.get("/api/plugins/pai-os/docs/NOPE").status_code == 404)
    for bad in ["..%2Fsecret", "..", "a b", "%2e%2e%2fsecret"]:
        code = c.get(f"/api/plugins/pai-os/docs/{bad}").status_code
        check(f"traversal blocked: {bad}", code in (400, 404), code)

    r = c.post("/api/plugins/pai-os/opportunities/O-101", json={"status": "sacuvana"})
    check("opportunity status update", r.status_code == 200 and r.json()["item"]["status"] == "sacuvana", r.text)
    saved = json.loads((data / "opportunities.json").read_text(encoding="utf-8"))
    check("status persisted to file", next(i for i in saved["items"] if i["id"] == "O-101")["status"] == "sacuvana")
    check("other items untouched", len(saved["items"]) == 6)
    check("invalid status rejected", c.post("/api/plugins/pai-os/opportunities/O-101", json={"status": "deleted"}).status_code == 400)
    check("unknown opportunity 404", c.post("/api/plugins/pai-os/opportunities/O-999", json={"status": "nova"}).status_code == 404)
    check("bad id rejected", c.post("/api/plugins/pai-os/opportunities/..%2Fx", json={"status": "nova"}).status_code in (400, 404))
    check("suggestion status update", c.post("/api/plugins/pai-os/suggestions/S-2", json={"status": "kasnije"}).status_code == 200)

    (data / "suggestions.json").write_text("{broken", encoding="utf-8")
    r = c.get("/api/plugins/pai-os/summary")
    check("broken JSON gives clear 500", r.status_code == 500 and "suggestions.json" in r.text, r.text[:200])

    os.environ.pop("PAI_DATA_DIR", None)
    os.environ["HERMES_HOME"] = str(Path(tmp) / "hh")
    spec = importlib.util.spec_from_file_location("pai_plugin_api_hh", PLUGIN)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    check("HERMES_HOME fallback → $HERMES_HOME/pai", mod.data_dir() == (Path(tmp) / "hh" / "pai").resolve(), str(mod.data_dir()))
    os.environ.pop("HERMES_HOME", None)

    empty = Path(tmp) / "empty"
    c2 = load_client(empty)
    r = c2.get("/api/plugins/pai-os/summary")
    check("missing data dir is fine", r.status_code == 200 and r.json()["docs"] == [] and r.json()["today"] is None, r.text[:200])

print()
print("ALL PASSED" if not failures else f"{len(failures)} FAILED: {failures}")
sys.exit(1 if failures else 0)
