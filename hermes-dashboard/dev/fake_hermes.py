"""Local stand-in for the Hermes dashboard, for developing the pai-os plugin without a Hermes install.

- Serves dev/host.html, which provides a minimal window.__HERMES_PLUGIN_SDK__ and loads the plugin bundle.
- Mounts the REAL plugin_api.py at /api/plugins/pai-os over a throwaway registry (dev/registry_fixture.py).
- Fakes the Kanban plugin API at /api/plugins/kanban with in-memory tasks shaped like the documented responses.

Run:  python hermes-dashboard/dev/fake_hermes.py   (needs fastapi + uvicorn)  → http://127.0.0.1:5181
"""

import importlib.util
import itertools
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

import uvicorn
from fastapi import APIRouter, FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

HERE = Path(__file__).resolve().parent
PLUGIN_DIR = HERE.parent / "plugin" / "pai-os" / "dashboard"

data_root = Path(tempfile.mkdtemp(prefix="pai-dev-"))
sys.path.insert(0, str(HERE))
from registry_fixture import build  # noqa: E402

# Example registry with the server's schema. PAI_DEV_WRITER=1 adds a stand-in writer so status buttons work.
os.environ["PAI_REGISTRY"] = str(build(data_root / "personal-ai-os", with_writer=os.environ.get("PAI_DEV_WRITER") == "1"))
shutil.copytree(HERE.parent / "example-data" / "pai", data_root / "pai")
os.environ["PAI_DATA_DIR"] = str(data_root / "pai")

spec = importlib.util.spec_from_file_location("pai_plugin_api", PLUGIN_DIR / "plugin_api.py")
plugin_api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin_api)

# --------------------------- fake Kanban API ---------------------------------
now = int(time.time())
_ids = itertools.count(100)
TASKS = {
    "t_plan": dict(title="Odobri plan migracije", status="ready", assignee="vladan", priority=3, body="Hermes Chief je provjerio okruženje. **Ništa se ne mijenja** dok ne odobriš.\n\n- Plan: D-01", block_reason="Otključava kreiranje agent profila"),
    "t_brief": dict(title="Popuni brief za automatizaciju komunikacije", status="todo", assignee="vladan", priority=2, body="Odgovori na 5 pitanja iz brief-a D-02."),
    "t_cv": dict(title="Pošalji CV i URL portfolija", status="todo", assignee="vladan", priority=2, body="Potrebno Career i Project agentu."),
    "t_env": dict(title="Provjera Hermes okruženja", status="done", assignee="default", priority=3, body="Faza 0–1 iz master prompta.", latest_summary="14/17 funkcija dostupno, plan poslat korisniku"),
    "t_skills": dict(title="Procjena nivoa vještina", status="running", assignee="learning", priority=2, body="Kratka procjena: full-stack, TypeScript, AI/automatizacija.", latest_summary="Poslao 6 pitanja, čeka odgovore"),
    "t_review": dict(title="Lekcija: webhookovi i LLM pozivi", status="review", assignee="learning", priority=1, body="Lekcija čeka tvoj pregled.", latest_summary="Lekcija spremna (25 min)"),
    "t_niche": dict(title="Istraživanje niše: računovodstveni servisi", status="blocked", assignee="research", priority=2, body="Čeka brief.", block_reason="Čeka t_brief"),
    "t_profiles": dict(title="Kreiraj profile agenata i Kanban", status="blocked", assignee="default", priority=2, body="Čeka odobrenje plana."),
    "t_portfolio": dict(title="Brief za redizajn portfolija", status="triage", assignee=None, priority=1, body="Čeka URL sajta."),
}
for tid, t in TASKS.items():
    t.update(id=tid, created_at=now - 86400, comments=[], events=[{"id": 1, "task_id": tid, "run_id": None, "kind": "created", "payload": {"by": "default"}, "created_at": now - 86400}])
TASKS["t_env"]["events"].append({"id": 2, "task_id": "t_env", "run_id": 1, "kind": "completed", "payload": {"summary": "14/17 funkcija dostupno"}, "created_at": now - 3600})
TASKS["t_skills"]["comments"].append({"id": 1, "task_id": "t_skills", "author": "vladan", "body": "Fokus na AI automatizaciju za male biznise.", "created_at": now - 7200})
LINKS = [("t_brief", "t_niche"), ("t_plan", "t_profiles")]
COLUMNS = ["triage", "todo", "ready", "scheduled", "running", "blocked", "review", "done"]

kanban = APIRouter()


def card(t):
    return {k: v for k, v in t.items() if k not in ("comments", "events")} | {"comment_count": len(t["comments"])}


@kanban.get("/board")
def board():
    return {"columns": [{"name": c, "tasks": [card(t) for t in TASKS.values() if t["status"] == c]} for c in COLUMNS],
            "tenants": [], "assignees": sorted({t["assignee"] for t in TASKS.values() if t["assignee"]}), "latest_event_id": 2, "now": int(time.time())}


@kanban.get("/boards")
def boards():
    return {"boards": [{"slug": "default", "name": "Default"}, {"slug": "personal-ai-os", "name": "Personal AI OS"}], "current": "default"}


def get(tid):
    if tid not in TASKS:
        raise HTTPException(404, "task not found")
    return TASKS[tid]


@kanban.get("/tasks/{tid}")
def task(tid: str):
    t = get(tid)
    parents = [p for p, c in LINKS if c == tid]
    children = [c for p, c in LINKS if p == tid]
    return {"task": card(t), "comments": t["comments"], "events": t["events"], "attachments": [],
            "links": {"parents": parents, "children": children},
            "link_tasks": [{"id": x, "title": TASKS[x]["title"], "status": TASKS[x]["status"]} for x in parents + children],
            "child_results": [], "runs": [{"id": 1}] if t["status"] in ("done", "running", "review") else []}


@kanban.patch("/tasks/{tid}")
def patch(tid: str, body: dict):
    t = get(tid)
    status = body.get("status")
    if status == "running":
        raise HTTPException(400, "Cannot set status to 'running' directly; use the dispatcher/claim path")
    if status and status not in COLUMNS + ["archived"]:
        raise HTTPException(400, "unknown status")
    if status:
        t["status"] = status
        t["events"].append({"id": next(_ids), "task_id": tid, "run_id": None, "kind": "status", "payload": {"status": status}, "created_at": int(time.time())})
    return {"task": card(t)}


@kanban.post("/tasks/{tid}/comments")
def comment(tid: str, body: dict):
    t = get(tid)
    if not body.get("body"):
        raise HTTPException(400, "body required")
    t["comments"].append({"id": next(_ids), "task_id": tid, "author": body.get("author", "dashboard"), "body": body["body"], "created_at": int(time.time())})
    return {"ok": True}


IDEMPOTENCY = {}


@kanban.post("/tasks")
def create(body: dict):
    if not body.get("title"):
        raise HTTPException(400, "title required")
    key = body.get("idempotency_key")
    if key and key in IDEMPOTENCY:
        return {"task": card(TASKS[IDEMPOTENCY[key]]), "warning": "duplicate idempotency_key"}
    tid = f"t_{next(_ids)}"
    TASKS[tid] = dict(id=tid, title=body["title"], body=body.get("body", ""), status="triage" if body.get("triage") else "todo",
                      assignee=body.get("assignee"), priority=body.get("priority", 0), created_at=int(time.time()), comments=[],
                      events=[{"id": next(_ids), "task_id": tid, "run_id": None, "kind": "created", "payload": {}, "created_at": int(time.time())}])
    if key:
        IDEMPOTENCY[key] = tid
    return {"task": card(TASKS[tid])}


# --------------------------- app ---------------------------------------------
app = FastAPI()
app.include_router(plugin_api.router, prefix="/api/plugins/pai-os")
app.include_router(kanban, prefix="/api/plugins/kanban")
app.mount("/plugin", StaticFiles(directory=PLUGIN_DIR), name="plugin")


@app.get("/")
def host():
    return FileResponse(HERE / "host.html", headers={"cache-control": "no-cache"})


if __name__ == "__main__":
    print(f"PAI_REGISTRY={os.environ['PAI_REGISTRY']}")
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("PORT", 5181)))
