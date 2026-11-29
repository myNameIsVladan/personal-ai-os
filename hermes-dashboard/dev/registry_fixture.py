"""Builds a throwaway registry.sqlite3 with the same schema as the server's canonical registry
(/opt/data/personal-ai-os/registry.sqlite3) and EXAMPLE content, for local tests only.

Optionally writes a minimal stand-in writer (registry.py with set_entity_status) next to it, so the dashboard's
write path can be tested; the real writer change is in registry-patch/.
"""

import json
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("Europe/Podgorica")

SCHEMA = """
CREATE TABLE entity (kind TEXT NOT NULL,id TEXT PRIMARY KEY,source TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,updated_at TEXT NOT NULL,payload TEXT NOT NULL);
CREATE TABLE checkin (day TEXT PRIMARY KEY,status TEXT NOT NULL CHECK(status IN ('pending','no_data','partial','complete')),updated_at TEXT NOT NULL);
CREATE TABLE answer (day TEXT NOT NULL REFERENCES checkin(day),question INTEGER NOT NULL CHECK(question BETWEEN 1 AND 6),body TEXT NOT NULL,PRIMARY KEY(day,question));
CREATE TABLE event (t TEXT NOT NULL,kind TEXT NOT NULL,subject TEXT NOT NULL,details TEXT NOT NULL);
CREATE TABLE work_index (legacy_id TEXT PRIMARY KEY,kanban_id TEXT UNIQUE NOT NULL,origin TEXT NOT NULL);
CREATE TABLE pai_cron_local (job TEXT NOT NULL, day TEXT NOT NULL, role TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, PRIMARY KEY(job,day));
CREATE TABLE pai_daily_delivery (job TEXT NOT NULL, day TEXT NOT NULL, attempt_at REAL NOT NULL, state TEXT NOT NULL, message_id TEXT, PRIMARY KEY(job,day));
"""

FAKE_WRITER = '''
"""Test stand-in for the registry writer: only set_entity_status."""
import json, sqlite3
from contextlib import closing
from datetime import datetime
from zoneinfo import ZoneInfo
ALLOWED = {"opportunity": {"nova","sacuvana","uradu","odbacena"}, "suggestion": {"nova","prihvacena","odbacena","kasnije"}}
def set_entity_status(path, kind, entity_id, status, actor):
    if status not in ALLOWED.get(kind, ()): raise ValueError("Nedozvoljen status")
    now = datetime.now(ZoneInfo("Europe/Podgorica")).isoformat(timespec="seconds")
    with closing(sqlite3.connect(path, timeout=10)) as c, c:
        c.execute("BEGIN IMMEDIATE")
        if not c.execute("SELECT 1 FROM entity WHERE kind=? AND id=?", (kind, entity_id)).fetchone(): raise KeyError(entity_id)
        c.execute("UPDATE entity SET status=?, version=version+1, updated_at=? WHERE kind=? AND id=?", (status, now, kind, entity_id))
        c.execute("INSERT INTO event VALUES (?,?,?,?)", (now, "status", f"{kind}:{entity_id}", json.dumps({"status": status, "actor": actor})))
'''


def _j(o):
    return json.dumps(o, ensure_ascii=False, sort_keys=True)


def build(folder: Path, with_writer: bool = False) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    db = folder / "registry.sqlite3"
    now = datetime.now(ZONE)
    today, ts = now.date().isoformat(), now.isoformat(timespec="seconds")
    rows = []

    def add(kind, key, status, data, source="primjer", version=1):
        rows.append((kind, key, source, status, version, ts, _j(data)))

    add("profile", "P-01", "confirmed", {"name": "Vladan", "timezone": "Europe/Podgorica"})
    for i, (title, metric, target, unit) in enumerate([("Prvi freelance ili poslovni prihod", "Prihod", 1, "prva uplata"), ("Zaposlenje u timu sa iskusnijim kolegama", "Prijave", 20, "prijava"), ("Redizajn portfolio sajta", "Objavljen sajt", 1, "sajt")], 1):
        add("goal", f"G-{i:02}", "active", {"title": title, "metric": metric, "target_value": target, "current_value": 0, "unit": unit, "horizon": "quarter", "metric_review": "baseline"})
    add("project", "PRJ-01", "needs_input", {"title": "Automatizacija ponavljajuće komunikacije sa klijentima", "body": "**Primjer.** Problem, ciljna grupa i sljedeći koraci.\n\n- brief čeka odgovore"})
    add("project", "PRJ-03", "not_started", {"title": "Redizajn portfolio sajta", "body": "Nije započet."})
    add("decision", "D-13", "nova", {"decision": "Orkestracija prelazi na Hermes Agent", "actor": "korisnik", "reason": "korisnikova odluka"})
    add("decision", "D-15", "nova", {"decision": "Dnevni ritam 80/25/15", "actor": "korisnik", "reason": "korisnikova odluka"})
    add("policy", "POLICY-01", "approved_preparation_only", {"minutes": [80, 25, 15], "timezone": "Europe/Podgorica", "protected_window": ["14:30", "17:00"], "automation": "paused", "outbound": "off"})
    add("opportunity", "O-001", "nova", {"cat": "klijent", "title": "Računovodstveni servis: ručni podsjetnici (primjer)", "agent": "research", "date": today, "source": "primjer", "fit": 82, "goal": "G-01", "why": "Primjer nalaza.", "how": "Primjer.", "next": "Pregledaj nacrt", "draft": True})
    add("opportunity", "O-002", "nova", {"cat": "ucenje", "title": "Testiranje poslovnih pravila (primjer)", "agent": "learning", "date": today, "source": "primjer", "fit": 75, "goal": "G-02", "why": "Primjer.", "next": "Dodaj u roadmap"})
    add("suggestion", "S-001", "nova", {"title": "Odgovori na brief PRJ-01 (primjer)", "why": "Blokira istraživanje.", "sources": "Kanban", "confidence": 0.9, "impact": "visok"})
    add("document", "DOC-001", "final", {"type": "Izvještaj", "title": "Primjer izvještaja", "agent": "default", "date": ts, "task": "t_plan",
                                         "body": "**Sažetak** primjera.\n\n- stavka\n\n<script>alert('xss')</script> <img src=x onerror=alert(1)>"})

    plan = {"priorities": [
        {"category": "projekat", "title": "PRJ-01: lokalni demo za jedan zahtjev i podsjetnik (primjer)", "why": "Mali tok za pokazati klijentu.", "minutes": 80, "window": "11:00–12:20", "status": "planned"},
        {"category": "učenje", "title": "Testiranje prelaza zahtjev → podsjetnik → primljeno (primjer)", "why": "Učenje na projektu.", "minutes": 25, "window": "12:20–12:45", "status": "planned"},
        {"category": "prilike/portfolio", "title": "Zapiši problem i šta demo pokazuje (primjer)", "why": "Portfolio.", "minutes": 15, "window": "12:45–13:00", "status": "planned"}]}
    with closing(sqlite3.connect(db)) as c, c:
        c.executescript(SCHEMA)
        c.executemany("INSERT INTO entity VALUES (?,?,?,?,?,?,?)", rows)
        c.execute("INSERT INTO pai_cron_local VALUES ('A-02',?, 'default','local_only',?,?)", (today, _j(plan), ts))
        c.execute("INSERT INTO pai_cron_local VALUES ('A-04',?, 'accountability','local_only',?,?)", (today, _j({"text": "Provjeri sljedeći nedovršeni korak PRJ-01 (primjer)."}), ts))
        c.execute("INSERT INTO pai_daily_delivery VALUES ('A-02',?,0,'sent','1')", (today,))
        c.execute("INSERT INTO checkin VALUES ('2026-11-28','partial',?)", (ts,))
        c.execute("INSERT INTO answer VALUES ('2026-11-28',1,'Pregled migration paketa (primjer)')")
        c.execute("INSERT INTO answer VALUES ('2026-11-28',3,'5h')")
        c.execute("INSERT INTO checkin VALUES ('2026-11-27','no_data',?)", (ts,))
    if with_writer:
        (folder / "registry.py").write_text(FAKE_WRITER, encoding="utf-8")
    return db


if __name__ == "__main__":
    import sys
    print(build(Path(sys.argv[1]), with_writer="--writer" in sys.argv))
