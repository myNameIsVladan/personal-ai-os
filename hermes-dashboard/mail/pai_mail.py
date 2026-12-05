"""Important-mail check for the Personal AI OS (every 2 hours from 09:00 to 21:00, Europe/Podgorica).

Deterministic and read-only: no LLM, no message body is ever fetched (Gmail format=metadata only), nothing is
sent, drafted, labelled or archived. It looks at mail that arrived since the last check and tells the user on
Telegram ONLY about the few that are really important; marketing, newsletters, social and promotions never
qualify. Delivery reuses the verified-owner route of the approved daily jobs.

Important means (first matching reason wins):
  reply      someone answered a thread in which the user already wrote (not an automatic message)
  security   account-security notice from a known provider
  money      invoice / payment-failed / overdue / subscription-ending notice (not bulk mail)
  work       interview, job offer, contract or deadline wording (not bulk mail)
  gmail      Gmail itself marks it Important, in the Primary tab, and it is not bulk mail
Bulk mail = List-Unsubscribe or Precedence: bulk/list/junk, or a Promotions/Social/Forums label.

Rules can be tuned in $HERMES_HOME/personal-ai-os/mail_rules.json (see DEFAULT_RULES). Set PAI_MAIL_DRY_RUN=1 to
print the decision instead of sending (nothing is recorded).
"""
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import closing
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), '/opt/hermes']

from registry import ZONE  # noqa: E402

SLOTS = [(h, 0) for h in range(9, 22, 2)]   # 09:00, 11:00, … 21:00 (every 2 hours)
WINDOW_MIN = 5
MAX_ITEMS = 5
FIRST_RUN_LOOKBACK_H = 24
MAX_CANDIDATES = 60

DEFAULT_RULES = {
    'bulk_labels': ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS', 'SPAM', 'TRASH', 'DRAFT'],
    'security_domains': ['accounts.google.com', 'google.com', 'github.com', 'hostinger.com', 'hostinger.io', 'cloudflare.com',
                         'anthropic.com', 'openai.com', 'supabase.com', 'telegram.org'],
    'security_subject': r'(security alert|sigurnosn\w*|new sign-?in|novo prijavljivanje|suspicious|sumnjiv\w*|password (was )?(changed|reset)|lozink\w* (je )?(promijenjen\w*|resetovan\w*)|account (was )?(locked|suspended|disabled)|nalog (je )?(blokiran|suspendovan)|unauthorized)',
    'money_subject': r'(invoice|faktura|ra[cč]un za|payment (failed|due|overdue|declined)|plaćanje (nije uspjelo|kasni|je odbijeno)|overdue|dospijeva|rok pla[cć]anja|subscription (is )?(ending|expired|cancel\w*)|billing (issue|problem)|refund)',
    'work_subject': r'(interview|intervju|job offer|ponuda za posao|offer letter|vaša prijava|your application (was|has been)|ugovor|contract|deadline|rok za)',
    'vip_senders': [],
    'ignore_senders': [],
    # Mailboxes to watch (name = short label shown in alerts when several are watched). type 'own' = a dedicated read-only
    # token in mail-accounts/<key>.token.json + <key>.client.json; type 'mcp' = the Hermes Gmail token (the Gmail account
    # the Chief's Gmail tools use). Override the whole list in "accounts" of mail_rules.json to watch fewer or other mailboxes.
    'accounts': [{'name': 'vladan-me', 'type': 'own', 'key': 'vladan-me'}, {'name': 'gmail-001', 'type': 'mcp'}],
}

REASON_TEXT = {
    'reply': 'odgovor na tvoju poruku',
    'security': 'bezbjednost naloga',
    'money': 'račun ili plaćanje',
    'work': 'posao ili klijent',
    'gmail': 'Gmail ga označava kao važan',
    'vip': 'važan pošiljalac',
}


def load_rules(path=None):
    rules = dict(DEFAULT_RULES)
    p = Path(path) if path else HERE / 'mail_rules.json'
    if p.is_file():
        try:
            extra = json.loads(p.read_text(encoding='utf-8'))
            if isinstance(extra, dict):
                rules.update({k: v for k, v in extra.items() if k in DEFAULT_RULES})
        except (OSError, ValueError):
            pass
    return rules


# --------------------------------------------------------------------------------------------------------------
# Classification (pure functions)
# --------------------------------------------------------------------------------------------------------------
def header(msg, name):
    name = name.lower()
    for h in msg.get('payload', {}).get('headers', []):
        if h.get('name', '').lower() == name:
            return h.get('value', '')
    return ''


def sender_parts(msg):
    raw = header(msg, 'From')
    m = re.match(r'\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$', raw)
    name, addr = (m.group(1).strip(), m.group(2).strip()) if m else ('', raw.strip())
    addr = addr.lower()
    return name or addr.split('@')[0], addr, addr.rsplit('@', 1)[-1] if '@' in addr else ''


def is_bulk(msg, rules):
    labels = set(msg.get('labelIds', []))
    if labels & set(rules['bulk_labels']):
        return True
    if header(msg, 'List-Unsubscribe') or header(msg, 'List-Id'):
        return True
    return header(msg, 'Precedence').lower() in ('bulk', 'list', 'junk')


def is_automatic(msg):
    return header(msg, 'Auto-Submitted').lower() not in ('', 'no') or bool(header(msg, 'X-Autoreply') or header(msg, 'X-Autorespond'))


def domain_matches(domain, domains):
    return any(domain == d or domain.endswith('.' + d) for d in domains)


def classify(msg, thread_has_user_message, rules):
    """Reason code (see module docstring) or None when the message is not important."""
    labels = set(msg.get('labelIds', []))
    if 'SENT' in labels or 'INBOX' not in labels:
        return None
    _name, addr, domain = sender_parts(msg)
    if addr in [s.lower() for s in rules['ignore_senders']]:
        return None
    subject = header(msg, 'Subject')
    if addr in [s.lower() for s in rules['vip_senders']]:
        return 'vip'
    bulk = is_bulk(msg, rules)
    if (not bulk) and thread_has_user_message and not is_automatic(msg):
        return 'reply'
    if domain_matches(domain, rules['security_domains']) and re.search(rules['security_subject'], subject, re.I) \
            and not (labels & {'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS', 'SPAM'}):
        return 'security'
    if bulk or is_automatic(msg):
        return None
    if re.search(rules['money_subject'], subject, re.I):
        return 'money'
    if re.search(rules['work_subject'], subject, re.I):
        return 'work'
    if 'IMPORTANT' in labels and 'CATEGORY_PRIMARY' in labels:
        return 'gmail'
    return None


def clean(text, limit):
    text = re.sub(r'[\x00-\x1f\x7f​-‏‪-‮⁠-⁤﻿]', ' ', text or '')
    text = re.sub(r'https?://\S+', '[link]', text)
    text = re.sub(r'(?i)\bMEDIA:', 'MEDIA ', text)
    text = re.sub(r'\s+', ' ', text).strip()
    return text if len(text) <= limit else text[:limit - 1] + '…'


def message_text(items, slot_label, tag=False):
    """items: [(reason, name, subject)]. Short, plain, Serbian; never quotes message bodies or links."""
    shown = items[:MAX_ITEMS]
    lines = [f'📬 Bitan mejl ({slot_label})' if len(items) == 1 else f'📬 {len(items)} bitnih mejlova ({slot_label})']
    for reason, name, subject, *rest in shown:
        where = f' [{clean(rest[0], 40)}]' if tag and rest and rest[0] else ''
        lines.append(f'• {clean(name, 40)}: {clean(subject, 90) or "(bez naslova)"} ({REASON_TEXT[reason]}){where}')
    if len(items) > len(shown):
        lines.append(f'… i još {len(items) - len(shown)}.')
    lines.append('Želiš da pogledamo ili da ti pripremim nacrt odgovora? Ništa ne šaljem bez tvog odobrenja.')
    return '\n'.join(lines)


# --------------------------------------------------------------------------------------------------------------
# Gmail access (read-only REST; the access token is refreshed in memory and never written back, so Hermes'
# own token file and its refresh handling are not touched)
# --------------------------------------------------------------------------------------------------------------
class GmailClient:
    API = 'https://gmail.googleapis.com/gmail/v1/users/me'

    def __init__(self, token_dir='/opt/data/mcp-tokens', name='google-gmail', own_key=None, own_dir='/opt/data/personal-ai-os/mail-accounts'):
        self.token_dir, self.name = Path(token_dir), name
        self.own_key, self.own_dir = own_key, Path(own_dir)
        self._access, self._exp = None, 0

    @classmethod
    def for_account(cls, account):
        return cls(own_key=account['key']) if account.get('type') == 'own' else cls()

    def _token(self):
        if self._access and time.time() < self._exp - 60:
            return self._access
        if self.own_key:
            tok = json.loads((self.own_dir / f'{self.own_key}.token.json').read_text())
            cli = json.loads((self.own_dir / f'{self.own_key}.client.json').read_text())
        else:
            tok = json.loads((self.token_dir / f'{self.name}.json').read_text())
            cli = json.loads((self.token_dir / f'{self.name}.client.json').read_text())
        if 'https://www.googleapis.com/auth/gmail.readonly' not in tok.get('scope', ''):
            raise PermissionError('Gmail token has no read scope')
        body = urllib.parse.urlencode({'grant_type': 'refresh_token', 'refresh_token': tok['refresh_token'],
                                       'client_id': cli['client_id'], 'client_secret': cli['client_secret']}).encode()
        with urllib.request.urlopen(urllib.request.Request('https://oauth2.googleapis.com/token', data=body), timeout=30) as r:
            data = json.load(r)
        self._access, self._exp = data['access_token'], time.time() + int(data.get('expires_in', 3500))
        return self._access

    def _get(self, path, params=None):
        url = f'{self.API}/{path}' + ('?' + urllib.parse.urlencode(params, doseq=True) if params else '')
        req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + self._token()})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)

    def list_ids(self, query, limit=MAX_CANDIDATES):
        data = self._get('messages', {'q': query, 'maxResults': limit})
        return [m['id'] for m in data.get('messages', [])]

    def metadata(self, mid):
        return self._get(f'messages/{mid}', {'format': 'metadata', 'metadataHeaders': ['From', 'Subject', 'List-Unsubscribe', 'List-Id', 'Precedence', 'Auto-Submitted', 'X-Autoreply', 'X-Autorespond']})

    def thread_has_user_message(self, thread_id, before_ms):
        data = self._get(f'threads/{thread_id}', {'format': 'minimal'})
        return any('SENT' in m.get('labelIds', []) and int(m.get('internalDate', 0)) < before_ms for m in data.get('messages', []))


# --------------------------------------------------------------------------------------------------------------
# State and run
# --------------------------------------------------------------------------------------------------------------
def _schema(c):
    c.executescript('''CREATE TABLE IF NOT EXISTS pai_mail_state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pai_mail_run (slot TEXT NOT NULL, day TEXT NOT NULL, at REAL NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('attempted','sent','uncertain','none','error')), message_id TEXT, important INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(slot, day));
    CREATE TABLE IF NOT EXISTS pai_mail_seen (gmail_id TEXT PRIMARY KEY, thread_id TEXT, at REAL NOT NULL, reason TEXT);''')


def slot_key(when):
    for h, m in SLOTS:
        delta = (when.hour * 60 + when.minute) - (h * 60 + m)
        if 0 <= delta < WINDOW_MIN:
            return f'{h:02d}{m:02d}'
    return None


def _state_key(acct):
    return f'last_check:{acct}' if acct else 'last_check'


def _seen_key(acct, mid):
    return f'{acct}:{mid}' if acct else mid


def _read_state(db, acct=''):
    """(last_check, seen ids) without writing anything; empty when the tables do not exist yet."""
    with closing(sqlite3.connect(Path(db).resolve().as_uri() + '?mode=ro', uri=True, timeout=10)) as c:
        have = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        row = c.execute('SELECT v FROM pai_mail_state WHERE k=?', (_state_key(acct),)).fetchone() if 'pai_mail_state' in have else None
        seen = {r[0] for r in c.execute('SELECT gmail_id FROM pai_mail_seen')} if 'pai_mail_seen' in have else set()
    return row, seen


def find_important(gmail, db, now_ts, rules, acct=''):
    row, seen = _read_state(db, acct)
    since = float(row[0]) if row else now_ts - FIRST_RUN_LOOKBACK_H * 3600
    ids = [i for i in gmail.list_ids(f'in:inbox after:{int(since)} -in:chats') if _seen_key(acct, i) not in seen]
    found, decided = [], []
    for mid in ids:
        msg = gmail.metadata(mid)
        labels = set(msg.get('labelIds', []))
        has_user = False
        if 'INBOX' in labels and not is_bulk(msg, rules):
            has_user = gmail.thread_has_user_message(msg.get('threadId'), int(msg.get('internalDate', 0)))
        reason = classify(msg, has_user, rules)
        decided.append((_seen_key(acct, mid), msg.get('threadId'), reason))
        if reason:
            name = sender_parts(msg)[0]
            found.append((reason, name, header(msg, 'Subject'), acct))
    return found, decided


def run(slot_label, *, db, gmail, clock, send, allowed, rules=None, dry_run=False):
    when = clock().astimezone(ZONE)
    key = slot_key(when) or ('dry' if dry_run else None)
    if key is None:
        return {'delivery': 'outside_window'}
    if not allowed():
        return {'delivery': 'paused'}
    day = when.date().isoformat()
    rules = rules or load_rules()
    now_ts = clock().timestamp()
    if not dry_run:
        with closing(sqlite3.connect(db, timeout=10)) as c, c:
            _schema(c)
            c.execute('BEGIN IMMEDIATE')
            if c.execute('SELECT 1 FROM pai_mail_run WHERE slot=? AND day=?', (key, day)).fetchone():
                return {'delivery': 'duplicate'}
            c.execute("INSERT INTO pai_mail_run VALUES (?,?,?,'attempted',NULL,0)", (key, day, now_ts))
    clients = gmail if isinstance(gmail, dict) else {'': gmail}   # a single client = legacy single-mailbox mode
    found, decided, errors, ok_accts = [], [], [], []
    for acct, client in clients.items():
        try:
            f, d = find_important(client, db, now_ts, rules, acct)
        except (OSError, ValueError, KeyError, PermissionError, urllib.error.URLError) as exc:
            errors.append(f'{acct or "default"}:{type(exc).__name__}')
            continue
        found += f
        decided += d
        ok_accts.append(acct)
    if not ok_accts:
        if not dry_run:
            with closing(sqlite3.connect(db, timeout=10)) as c, c:
                c.execute("UPDATE pai_mail_run SET state='error' WHERE slot=? AND day=?", (key, day))
        return {'delivery': 'error', 'error': ','.join(errors)}
    text = message_text(found, slot_label, tag=len(clients) > 1) if found else None   # name the mailbox when several are watched
    if dry_run:
        return {'delivery': 'dry_run', 'checked': len(decided), 'important': len(found), 'text': text,
                'reasons': [d[2] for d in decided if d[2]], 'accounts': ok_accts, 'errors': errors}
    state, receipt = 'none', None
    if text:
        state = 'uncertain'
        try:
            receipt = send(text)
            if not isinstance(receipt, str) or not re.fullmatch(r'[1-9][0-9]*', receipt):
                raise ValueError('unverified receipt')
            state = 'sent'
        except (ValueError, TimeoutError, OSError):
            receipt = None
    with closing(sqlite3.connect(db, timeout=10)) as c, c:
        c.execute('UPDATE pai_mail_run SET state=?, message_id=?, important=? WHERE slot=? AND day=?', (state, receipt, len(found), key, day))
        # Only advance the window and remember messages when the user was told (or nothing needed telling).
        if state in ('sent', 'none'):
            c.executemany('INSERT OR IGNORE INTO pai_mail_seen VALUES (?,?,?,?)', [(m, t, now_ts, r) for m, t, r in decided])
            for acct in ok_accts:
                c.execute('INSERT INTO pai_mail_state VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', (_state_key(acct), str(now_ts)))
    out = {'delivery': state, 'checked': len(decided), 'important': len(found)}
    if errors:
        out['errors'] = errors   # one mailbox failed; the others were still checked
    return out


def approved():
    from agent.estop import is_engaged
    from stage2_runtime import HOME
    if is_engaged():
        return False
    jobs = json.loads((HOME / 'cron/jobs.json').read_text())['jobs']
    rows = [j for j in jobs if j.get('script') == 'pai-mail-check.py']
    return bool(rows) and all(r.get('enabled') is True and r.get('no_agent') is True and r.get('deliver') == 'local'
                              and r.get('timezone') == ZONE.key and r.get('catch_up') is False for r in rows)


def main():
    os.umask(0o077)
    from stage2_runtime import DB
    clock = lambda: datetime.now(ZONE)
    when = clock()
    key = slot_key(when)
    dry = os.environ.get('PAI_MAIL_DRY_RUN') == '1'
    if key is None and not dry:
        print(json.dumps({'delivery': 'outside_window'}))
        return 0
    label = f'{key[:2]}:{key[2:]}' if key else 'probno'
    try:
        gmail = {a['name']: GmailClient.for_account(a) for a in load_rules()['accounts']}
        if dry:
            out = run(label, db=DB, gmail=gmail, clock=clock, send=None, allowed=lambda: True, dry_run=True)
        else:
            from daily_rollout import send_native, verified_owner
            owner = verified_owner()
            out = run(label, db=DB, gmail=gmail, clock=clock, send=lambda t: send_native(owner, t), allowed=approved)
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(json.dumps({'delivery': 'guard_or_local_error', 'error': type(exc).__name__}))
        return 1
    print(json.dumps(out, ensure_ascii=False))
    return int(out.get('delivery') in ('uncertain', 'error') or bool(out.get('errors')))
