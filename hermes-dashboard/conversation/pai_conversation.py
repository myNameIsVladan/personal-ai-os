"""Personal, readiness-based Telegram prompts for the Personal AI OS (replaces the fixed A-02/A-04/A-05 texts).

Deterministic and cheap: no LLM call here. Each slot sends at most ONE short message per day, only when it makes
sense for the state of the day (pai_day in the registry); the actual conversation (plan, next step, check-in
questions, presenting news) is done by the Chief in chat when the user answers.

Slots (Europe/Podgorica):
  greet      10:00  "Dobro jutro, Vladane … javi kad krećemo"
  remind     12:00  one gentle reminder, only if the user has not started and has not taken the day off
  news       13:00 / 19:30  only if there are unannounced opportunities/documents/suggestions
  afternoon  17:00  only if the user worked today: "spreman da nastavimo?"
  checkin    21:30  offer the check-in (skipped on a day off or when today's check-in is already complete)

Delivery reuses daily_rollout's verified owner route and native `hermes send` (same guards as the approved jobs).
Set PAI_CONV_DRY_RUN=1 to print the message instead of sending (nothing is recorded).
"""
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), '/opt/hermes']

from registry import ZONE, day_status, mark_announced, unannounced  # noqa: E402

SLOTS = {'greet': [(10, 0)], 'remind': [(12, 0)], 'news': [(13, 0), (19, 30)], 'afternoon': [(17, 0)], 'checkin': [(21, 30)]}
PROTECTED = ((14, 30), (17, 0))   # no prompts while training, except a slot exactly at 17:00
WINDOW_MIN = 5
KIND_WORDS = {'opportunity': ('nova prilika', 'nove prilike', 'novih prilika'),
              'document': ('izvještaj', 'izvještaja', 'izvještaja'),
              'suggestion': ('ideja', 'ideje', 'ideja')}


def plural(n, forms):
    one, few, many = forms
    if n % 10 == 1 and n % 100 != 11: return one
    if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14: return few
    return many


def slot_key(slot, when):
    """Delivery key for the slot occurrence that is due now, or None when outside every window of the slot."""
    for h, m in SLOTS[slot]:
        delta = (when.hour * 60 + when.minute) - (h * 60 + m)
        if 0 <= delta < WINDOW_MIN:
            return f'{slot}@{h:02d}{m:02d}'
    return None


def in_protected(when):
    t = (when.hour, when.minute)
    return PROTECTED[0] <= t < PROTECTED[1]


def _ro(db):
    return sqlite3.connect(Path(db).resolve().as_uri() + '?mode=ro', uri=True, timeout=5)


def context(db, when):
    day = when.date().isoformat()
    yesterday = (when.date() - timedelta(days=1)).isoformat()
    with closing(_ro(db)) as c:
        tables = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        tomorrow_plan = None
        if 'answer' in tables:
            row = c.execute('SELECT body FROM answer WHERE day=? AND question=6', (yesterday,)).fetchone()
            tomorrow_plan = row[0].strip() if row and row[0].strip() else None
        checkin = None
        if 'checkin' in tables:
            row = c.execute('SELECT status FROM checkin WHERE day=?', (day,)).fetchone()
            checkin = row[0] if row else None
    return {'day': day, 'status': day_status(db, day), 'yesterday_next': tomorrow_plan, 'checkin': checkin, 'news': unannounced(db)}


def message(slot, ctx):
    """The text to send for this slot, or None when nothing should be sent today."""
    status = ctx['status']
    if slot == 'greet':
        if status in ('off', 'started', 'done'):
            return None
        lines = ['Dobro jutro, Vladane 👋', 'Javi kad želiš da krenemo, pa ti pravim plan za danas.']
        if ctx['yesterday_next']:
            lines.append(f'Juče si rekao da želiš da nastaviš: „{ctx["yesterday_next"][:200]}“.')
        return '\n'.join(lines)
    if slot == 'remind':
        if status is not None:
            return None
        return ('Vladane, samo da provjerim: radimo li danas nešto?\n'
                'Napiši „krećem“ kad budeš spreman, ili „danas pauza“ pa te danas više ne diram.')
    if slot == 'news':
        if status == 'off' or not ctx['news']:
            return None
        counts = {}
        for kind, _id, _title in ctx['news']:
            counts[kind] = counts.get(kind, 0) + 1
        parts = [f'{n} {plural(n, KIND_WORDS[k])}' for k, n in counts.items() if k in KIND_WORDS]
        return (f'Imam novosti za tebe: {", ".join(parts)}.\n'
                'Želiš da ti ih ukratko predstavim? Odgovori „da“ ili „kasnije“.')
    if slot == 'afternoon':
        if status != 'started':
            return None
        return ('Nadam se da je trening dobro prošao 💪\n'
                'Kad budeš spreman da nastavimo, javi, pa ti dam naredni korak za drugi blok.')
    if slot == 'checkin':
        if status == 'off' or ctx['checkin'] == 'complete':
            return None
        if status in ('started', 'done'):
            return 'Kako je prošao dan? Imaš li 2 minuta za kratki check-in?\nNapiši „da“ pa te pitam redom, ili „preskačem“.'
        return ('Danas nismo radili zajedno, i to je u redu.\n'
                'Ako želiš, zabilježi kratko kako je prošao dan (napiši „check-in“), ili samo „preskačem“.')
    raise ValueError(slot)


def _schema(c):
    c.execute('''CREATE TABLE IF NOT EXISTS pai_conv_delivery (
        slot TEXT NOT NULL, day TEXT NOT NULL, attempt_at REAL NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('attempted','sent','uncertain','skipped')),
        message_id TEXT, PRIMARY KEY(slot, day))''')


def run(slot, *, db, clock, send, allowed, dry_run=False):
    when = clock().astimezone(ZONE)
    key = slot_key(slot, when)
    if key is None:
        return {'slot': slot, 'delivery': 'outside_window'}
    if in_protected(when) and key != 'afternoon@1700':
        return {'slot': slot, 'delivery': 'protected_window'}
    if not allowed():
        return {'slot': slot, 'delivery': 'paused'}
    day = when.date().isoformat()
    ctx = context(db, when)
    text = message(slot, ctx)
    if dry_run:
        return {'slot': key, 'day': day, 'delivery': 'dry_run', 'text': text}
    with closing(sqlite3.connect(db, timeout=10)) as c, c:
        _schema(c)
        c.execute('BEGIN IMMEDIATE')
        if c.execute('SELECT 1 FROM pai_conv_delivery WHERE slot=? AND day=?', (key, day)).fetchone():
            return {'slot': key, 'delivery': 'duplicate'}
        c.execute("INSERT INTO pai_conv_delivery VALUES (?,?,?,?,NULL)", (key, day, clock().timestamp(), 'attempted' if text else 'skipped'))
    if not text:
        return {'slot': key, 'day': day, 'delivery': 'skipped'}
    if len(text) > 1500 or re.search(r'(?i)\bMEDIA:', text):
        raise ValueError('unexpected outbound format')
    result, receipt = 'uncertain', None
    try:
        receipt = send(text)
        if not isinstance(receipt, str) or not re.fullmatch(r'[1-9][0-9]*', receipt):
            raise ValueError('unverified receipt')
        result = 'sent'
    except (ValueError, TimeoutError, OSError):
        receipt = None
    with closing(sqlite3.connect(db, timeout=10)) as c, c:
        c.execute('UPDATE pai_conv_delivery SET state=?, message_id=? WHERE slot=? AND day=? AND state=?', (result, receipt, key, day, 'attempted'))
    if result == 'sent' and slot == 'news':
        mark_announced(db, [f'{k}:{i}' for k, i, _ in ctx['news']])
    return {'slot': key, 'day': day, 'delivery': result}


def approved(slot):
    """Emergency stop off, and exactly this script is an enabled, no-agent, local-delivery job in this timezone."""
    from agent.estop import is_engaged
    from stage2_runtime import HOME
    if is_engaged():
        return False
    jobs = json.loads((HOME / 'cron/jobs.json').read_text())['jobs']
    rows = [j for j in jobs if j.get('script') == f'pai-conv-{slot}.py']
    return (len(rows) >= 1 and all(r.get('enabled') is True and r.get('no_agent') is True and r.get('deliver') == 'local'
                                   and r.get('timezone') == ZONE.key and r.get('catch_up') is False for r in rows))


def main(slot):
    os.umask(0o077)
    from stage2_runtime import DB
    clock = lambda: datetime.now(ZONE)
    dry = os.environ.get('PAI_CONV_DRY_RUN') == '1'
    try:
        if dry:
            out = run(slot, db=DB, clock=clock, send=None, allowed=lambda: True, dry_run=True)
        else:
            from daily_rollout import send_native, verified_owner
            owner = verified_owner()
            out = run(slot, db=DB, clock=clock, send=lambda text: send_native(owner, text), allowed=lambda: approved(slot))
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(json.dumps({'slot': slot, 'delivery': 'guard_or_local_error', 'error': type(exc).__name__}))
        return 1
    print(json.dumps(out, ensure_ascii=False))
    return int(out.get('delivery') == 'uncertain')
