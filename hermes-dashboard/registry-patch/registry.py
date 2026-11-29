"""Operator-only SQLite registry; profile projections are not OS-level ACLs."""
import argparse
import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ZONE = ZoneInfo('Europe/Podgorica')
ROLES = {
 'default': {'profile','memory','goal','project','decision','policy'},
 'learning': {'goal','project','policy'}, 'accountability': {'goal','project','policy'},
 'research': {'goal','project','policy'}, 'client': {'goal','project','policy'},
 'career': {'goal','project','policy'}, 'project': {'goal','project','policy'},
 'business': {'goal','project','policy'}, 'execution': {'goal','project','policy'},
}
QUESTIONS = ('Šta si danas završio?', 'Šta si naučio?', 'Koliko si vremena radio?', 'Šta ti je predstavljalo problem?', 'Jesi li kontaktirao klijente ili se prijavio za posao?', 'Šta želiš da nastaviš sjutra?')

def now(): return datetime.now(ZONE).isoformat(timespec='seconds')
def _json(obj): return json.dumps(obj, ensure_ascii=False, sort_keys=True)
def _db(path):
    c=sqlite3.connect(path,timeout=10)
    c.execute('PRAGMA foreign_keys = ON')
    return c

def seed(path, package):
    package=Path(package)
    def load(folder): return json.loads((package/'data/db-export'/f'{folder}.json').read_text())
    projects=(package/'PROJECTS.md').read_text()
    records=[]
    def add(kind, key, source, status, data, version=1):
        records.append((kind,key,source,status,version,now(),_json(data)))
    raw,=load('user_profile')
    raw['profile']['hosting']='Hostinger / Hermes (potvrđeno politikom v2)'
    add('profile','P-01','user_profile.json + HERMES_RUNTIME_POLICY.md','confirmed',raw,2)
    for i,row in enumerate(load('goals'),1):
        row['metric_review']='needs_confirmation' if i in (2,3,5) else 'baseline'
        add('goal',f'G-{i:02}','goals.json + SHARED_MEMORY.md',row['status'],row)
    for i,row in enumerate(load('memories'),1):
        if i==2: row['interpretation']='Dostupnost, ne obavezan rad. Važi POLICY-01 80/25/15.'
        if i==8: row['confidence_note']='Sirovi DB: 0.9; kurirani SHARED_MEMORY: 0.6; nerazriješena procjena, ne činjenica.'
        add('memory',f'M-{i:02}','memories.json + SHARED_MEMORY.md',row['kind'],row)
    titles=list(re.finditer(r'^## (PRJ-\d+) — (.+)$',projects,re.M))
    statuses=['needs_input','historical_local','not_started','not_started','assumption']
    for i,m in enumerate(titles):
        body=projects[m.end():titles[i+1].start() if i+1<len(titles) else len(projects)].strip()
        add('project',m[1],'PROJECTS.md',statuses[i],{'title':m[2],'body':body})
    for line in (package/'DECISION_LOG.md').read_text().splitlines():
        if line.startswith('| D-'):
            key, decision, actor, why, status=(x.strip() for x in line.strip('|').split('|'))
            add('decision',key,'DECISION_LOG.md',status,{'decision':decision,'actor':actor,'reason':why})
    add('policy','POLICY-01','HERMES_RUNTIME_POLICY.md + odobrenje migracije','approved_preparation_only',{'minutes':[80,25,15],'timezone':ZONE.key,'protected_window':['14:30','17:00'],'model':'gpt-6.2-sol','provider':'openai-codex','max_automated_jobs':2,'outbound':'off','automation':'paused','locale':'sr-ME / ijekavica'})
    with closing(_db(path)) as c, c:
        c.executescript('''CREATE TABLE IF NOT EXISTS entity (kind TEXT NOT NULL,id TEXT PRIMARY KEY,source TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,updated_at TEXT NOT NULL,payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS checkin (day TEXT PRIMARY KEY,status TEXT NOT NULL CHECK(status IN ('pending','no_data','partial','complete')),updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS answer (day TEXT NOT NULL REFERENCES checkin(day),question INTEGER NOT NULL CHECK(question BETWEEN 1 AND 6),body TEXT NOT NULL,PRIMARY KEY(day,question));
        CREATE TABLE IF NOT EXISTS delivery (job TEXT NOT NULL,day TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','attempted','sent','uncertain','skipped')),updated_at TEXT NOT NULL,PRIMARY KEY(job,day));
        CREATE TABLE IF NOT EXISTS work_index (legacy_id TEXT PRIMARY KEY,kanban_id TEXT UNIQUE NOT NULL,origin TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS event (t TEXT NOT NULL,kind TEXT NOT NULL,subject TEXT NOT NULL,details TEXT NOT NULL);''')
        c.execute('BEGIN IMMEDIATE')
        c.executemany('INSERT INTO entity VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',records)
    os.chmod(path,0o600)

def view(path, role):
    if role not in ROLES: raise ValueError('Nepoznata uloga')
    result={k:[] for k in sorted(ROLES[role])}
    uri=Path(path).resolve().as_uri()+'?mode=ro'
    with closing(sqlite3.connect(uri,uri=True)) as c:
        c.execute('BEGIN')
        for kind,key,source,status,version,payload in c.execute('SELECT kind,id,source,status,version,payload FROM entity ORDER BY id'):
            if kind in result:
                obj=json.loads(payload)
                if kind=='project' and role!='default':
                    # For specialists use vetted per-project summaries, not repo locations or personal IDs.
                    public={
                     'PRJ-01':'Javno istražiti ponavljajuću komunikaciju; MVP je neprovjerena hipoteza: nedostajući dokumenti, jedan nacrt podsjetnika, pregled čovjeka prije slanja.',
                     'PRJ-02':'Stari sistem faze 1 radio lokalno po paketu; migracija na Hermes. Nema zabilježene istorije zadataka.',
                     'PRJ-03':'Redizajn portfolija nije započet. URL postojećeg portfolija i CV nijesu u evidenciji.',
                     'PRJ-04':'Nema potvrđene ideje za proizvod.', 'PRJ-05':'Nepotvrđena ideja: defanzivni security review; bez skeniranja.'}
                    obj={'title':obj['title'],'summary':public.get(key,'Za detalje tražiti odobreni brief od Chiefa.')}
                result[kind].append(dict(id=key,source=source,status=status,version=version,data=obj))
    return result

def _date(day):
    if not isinstance(day,str) or date.fromisoformat(day).isoformat()!=day:
        raise ValueError('Datum mora biti YYYY-MM-DD u Europe/Podgorica')
    return day

def record_checkin(path, day, answers):
    day=_date(day)
    if any(type(k) is not int or not 1<=k<=6 or not isinstance(v,str) or not v.strip() or len(v)>10000 for k,v in answers.items()):
        raise ValueError('Potrebni su validan broj pitanja i doslovni odgovor')
    with closing(_db(path)) as c,c:
        c.execute('BEGIN IMMEDIATE')
        c.execute("INSERT OR IGNORE INTO checkin VALUES (?,'pending',?)",(day,now()))
        for question,body in answers.items():
            prev=c.execute('SELECT body FROM answer WHERE day=? AND question=?',(day,question)).fetchone()
            if prev and prev[0]!=body: raise ValueError('Izmjena postojećeg odgovora zahtijeva uređivačku odluku')
            c.execute('INSERT OR IGNORE INTO answer VALUES (?,?,?)',(day,question,body))
        n,=c.execute('SELECT COUNT(*) FROM answer WHERE day=?',(day,)).fetchone()
        if n:
            c.execute('UPDATE checkin SET status=?,updated_at=? WHERE day=?',('complete' if n==6 else 'partial',now(),day))
        return c.execute('SELECT status FROM checkin WHERE day=?',(day,)).fetchone()[0]

def mark_missing(path,day):
    day=_date(day)
    with closing(_db(path)) as c,c:
        c.execute("INSERT INTO checkin VALUES (?,'no_data',?) ON CONFLICT(day) DO UPDATE SET status='no_data', updated_at=excluded.updated_at WHERE checkin.status='pending' AND NOT EXISTS (SELECT 1 FROM answer WHERE day=excluded.day)",(day,now()))

# --- Dashboard content entities (added for the pai-os dashboard; additive, existing behaviour unchanged) -------
# Opportunities, documents and suggestions live in the same canonical `entity` table. Only the Chief (`default`)
# creates or updates them; specialists hand findings to the Chief on their Kanban card. The user may change the
# status of opportunities/suggestions from the dashboard (actor `user:dashboard`). Every change is versioned and
# logged in `event`.
CONTENT_RULES = {
 'opportunity': {'required': ('title','cat'), 'statuses': ('nova','sacuvana','uradu','odbacena'), 'initial': 'nova',
                 'cats': ('posao','klijent','trend','biznis','ucenje')},
 'suggestion': {'required': ('title','why'), 'statuses': ('nova','prihvacena','odbacena','kasnije'), 'initial': 'nova'},
 'document': {'required': ('title','type','body'), 'statuses': ('draft','final'), 'initial': 'final',
              'types': ('Brief','Izvještaj','Lekcija','Istraživanje')},
}
CONTENT_WRITERS = {'default'}
STATUS_ACTORS = {'default', 'user:dashboard'}
_ID = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$')
MAX_PAYLOAD = 200_000

def _content_payload(kind, data):
    rules = CONTENT_RULES.get(kind)
    if rules is None: raise ValueError('Nepoznata vrsta zapisa')
    if not isinstance(data, dict): raise ValueError('Podaci moraju biti JSON objekat')
    for field in rules['required']:
        if not isinstance(data.get(field), str) or not data[field].strip(): raise ValueError(f'Nedostaje polje: {field}')
    if 'status' in data or 'id' in data: raise ValueError('id i status se ne šalju u podacima')
    if kind == 'opportunity':
        if data['cat'] not in rules['cats']: raise ValueError('cat mora biti: ' + ', '.join(rules['cats']))
        if 'fit' in data and (type(data['fit']) is not int or not 0 <= data['fit'] <= 100): raise ValueError('fit mora biti cio broj 0–100')
    if kind == 'document' and data['type'] not in rules['types']: raise ValueError('type mora biti: ' + ', '.join(rules['types']))
    if kind == 'suggestion' and 'confidence' in data and not (type(data['confidence']) in (int, float) and 0 <= data['confidence'] <= 1):
        raise ValueError('confidence mora biti 0–1')
    text = _json(data)
    if len(text.encode('utf-8')) > MAX_PAYLOAD: raise ValueError('Zapis je prevelik')
    return text

def put_entity(path, kind, key, data, source, actor='default'):
    """Create or update an opportunity/document/suggestion. Idempotent: identical data is a no-op.
    An update keeps the current status (the user may already have handled the item)."""
    if actor not in CONTENT_WRITERS: raise PermissionError('Samo Chief upisuje ovu vrstu zapisa')
    if not isinstance(key, str) or not _ID.match(key): raise ValueError('Nevažeći ID')
    if not isinstance(source, str) or not source.strip(): raise ValueError('Porijeklo (source) je obavezno')
    payload = _content_payload(kind, data)
    with closing(_db(path)) as c, c:
        c.execute('BEGIN IMMEDIATE')
        row = c.execute('SELECT kind,status,version,payload FROM entity WHERE id=?', (key,)).fetchone()
        if row and row[0] != kind: raise ValueError(f'ID {key} već postoji kao {row[0]}')
        if row and row[3] == payload: return row[2]
        t = now()
        if row:
            version = row[2] + 1
            c.execute('UPDATE entity SET source=?,version=?,updated_at=?,payload=? WHERE id=?', (source, version, t, payload, key))
        else:
            version = 1
            c.execute('INSERT INTO entity VALUES (?,?,?,?,?,?,?)', (kind, key, source, CONTENT_RULES[kind]['initial'], version, t, payload))
        c.execute('INSERT INTO event VALUES (?,?,?,?)', (t, 'put', f'{kind}:{key}', _json({'actor': actor, 'version': version})))
        return version

def set_entity_status(path, kind, key, status, actor):
    """Change the status of an opportunity/suggestion (the user from the dashboard, or the Chief)."""
    if actor not in STATUS_ACTORS: raise PermissionError('Nedozvoljen izvršilac')
    rules = CONTENT_RULES.get(kind)
    if rules is None or kind == 'document': raise ValueError('Status se mijenja samo za prilike i prijedloge')
    if status not in rules['statuses']: raise ValueError('Nedozvoljen status')
    if not isinstance(key, str) or not _ID.match(key): raise ValueError('Nevažeći ID')
    with closing(_db(path)) as c, c:
        c.execute('BEGIN IMMEDIATE')
        row = c.execute('SELECT status,version FROM entity WHERE kind=? AND id=?', (kind, key)).fetchone()
        if row is None: raise KeyError(key)
        if row[0] == status: return row[1]
        t = now(); version = row[1] + 1
        c.execute('UPDATE entity SET status=?,version=?,updated_at=? WHERE kind=? AND id=?', (status, version, t, kind, key))
        c.execute('INSERT INTO event VALUES (?,?,?,?)', (t, 'status', f'{kind}:{key}', _json({'actor': actor, 'from': row[0], 'to': status, 'version': version})))
        return version

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__); p.add_argument('command',choices=['seed','view','put','status']); p.add_argument('--role',choices=ROLES,default='default')
    p.add_argument('--kind',choices=sorted(CONTENT_RULES)); p.add_argument('--id'); p.add_argument('--source'); p.add_argument('--json',help='JSON fajl sa podacima ili - za stdin'); p.add_argument('--status')
    a=p.parse_args()
    db=Path(__file__).with_name('registry.sqlite3')
    if a.command=='seed': seed(db,Path('/opt/data/migration-v2')); print('Seed: OK; postojeći zapisi nepromijenjeni')
    elif a.command=='put':
        if not (a.kind and a.id and a.source and a.json): p.error('put traži --kind --id --source --json')
        import sys
        raw=sys.stdin.read() if a.json=='-' else Path(a.json).read_text(encoding='utf-8')
        print(json.dumps({'id':a.id,'kind':a.kind,'version':put_entity(db,a.kind,a.id,json.loads(raw),a.source,'default')},ensure_ascii=False))
    elif a.command=='status':
        if not (a.kind and a.id and a.status): p.error('status traži --kind --id --status')
        print(json.dumps({'id':a.id,'kind':a.kind,'version':set_entity_status(db,a.kind,a.id,a.status,'default')},ensure_ascii=False))
    else: print(json.dumps(view(db,a.role),ensure_ascii=False,indent=2))
