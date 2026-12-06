import hashlib
from contextlib import closing
import json
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'registry-patch')]
import pai_observer as ob  # noqa: E402
from registry import put_entity  # noqa: E402

ZONE = ZoneInfo('Europe/Podgorica')
NOW = datetime(2026, 12, 6, 18, 0, tzinfo=ZONE)


def iso(days_ago):
    return (NOW - timedelta(days=days_ago)).isoformat()


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = Path(self.tmp.name)
        self.db, self.jobs, self.ex, self.kb, self.log = t / 'r.db', t / 'jobs.json', t / 'ex.db', t / 'k.db', t / 'e.log'
        with closing(sqlite3.connect(self.db)) as c, c:   # minimalna šema registra kakvu writer očekuje
            c.executescript('''CREATE TABLE entity (kind TEXT NOT NULL,id TEXT PRIMARY KEY,source TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,updated_at TEXT NOT NULL,payload TEXT NOT NULL);
            CREATE TABLE event (t TEXT NOT NULL,kind TEXT NOT NULL,subject TEXT NOT NULL,details TEXT NOT NULL);
            CREATE TABLE pai_mail_run (slot TEXT, day TEXT, at REAL, state TEXT, message_id TEXT, important INTEGER DEFAULT 0, PRIMARY KEY(slot,day));
            CREATE TABLE pai_conv_delivery (slot TEXT, day TEXT, attempt_at REAL, state TEXT, message_id TEXT, PRIMARY KEY(slot,day));''')
            c.execute("INSERT INTO pai_mail_run VALUES ('0900','2026-12-05',0,'none',NULL,0)")
            c.execute("INSERT INTO pai_mail_run VALUES ('1100','2026-12-05',0,'error',NULL,0)")
            c.execute("INSERT INTO pai_mail_run VALUES ('0900','2026-10-01',0,'sent',NULL,1)")      # van prozora
            c.execute("INSERT INTO pai_conv_delivery VALUES ('greet','2026-12-05',0,'skipped',NULL)")
        self.jobs.write_text(json.dumps({'jobs': [
            {'id': 'a', 'name': 'pai_mail_2h', 'enabled': True, 'no_agent': True, 'failure_streak': 2, 'last_error': 'boom https://x.io a@b.com'},
            {'id': 'b', 'name': 'stari', 'enabled': False, 'no_agent': True}]}))
        with closing(sqlite3.connect(self.ex)) as c, c:
            c.execute('CREATE TABLE executions (id TEXT, job_id TEXT, status TEXT, started_at TEXT)')
            c.execute('CREATE TABLE cron_incidents (id TEXT, first_seen_at TEXT)')
            c.executemany('INSERT INTO executions VALUES (?,?,?,?)', [('1', 'a', 'ok', iso(1)), ('2', 'a', 'failed', iso(2)), ('3', 'a', 'ok', iso(40))])
            c.execute('INSERT INTO cron_incidents VALUES (?,?)', ('i', iso(2)))
        with closing(sqlite3.connect(self.kb)) as c, c:
            c.execute('CREATE TABLE tasks (id TEXT, assignee TEXT, status TEXT, created_at TEXT, consecutive_failures INTEGER)')
            c.execute('CREATE TABLE task_runs (profile TEXT, outcome TEXT, ended_at TEXT)')
            c.executemany('INSERT INTO tasks VALUES (?,?,?,?,?)', [('t1', 'research', 'ready', iso(30), 0), ('t2', 'user', 'done', iso(30), 0), ('t3', 'research', 'ready', iso(1), 2)])
            c.execute("INSERT INTO task_runs VALUES ('research','blocked',?)", (iso(1),))
        self.log.write_text('2026-12-05 10:00:00,1 WARNING hermes_plugins.platforms__telegram.adapter: [Telegram] pozdrav a@b.com\n'
                            '2026-12-05 10:00:01,1 ERROR agent.tool_executor: x\n2026-10-01 10:00:00,1 ERROR old.thing: x\n')

    def tearDown(self):
        self.tmp.cleanup()

    def paths(self):
        return dict(jobs=self.jobs, exec_db=self.ex, kanban=self.kb, errors=self.log)

    def q(self, sql):
        with closing(sqlite3.connect(self.db)) as c:
            return c.execute(sql).fetchone()

    def digest(self):
        return hashlib.sha256(self.db.read_bytes()).hexdigest()


GOOD = {'items': [{'title': 'Mejl provjera pada', 'why': 'Greška u 1 od 2 provjere.', 'evidence': 'pai_mail_run error=1',
                   'change': 'Provjeriti token .me naloga.', 'impact': 'srednji', 'confidence': 0.7}]}


class CollectTests(Fixture):
    def test_collect_counts_only_window(self):
        m = ob.collect(NOW, db=self.db, **self.paths())
        self.assertEqual(m['registar']['mejl_provjere'], {'none': 1, 'error': 1})
        self.assertEqual(m['cron']['runs_by_status'], {'ok': 1, 'failed': 1})
        self.assertEqual(m['cron']['incidents'], 1)
        self.assertEqual(m['cron']['paused'], 1)
        self.assertEqual(m['kanban']['starije_od_14_dana_nezavrseno'], {'default:research': 1})
        self.assertEqual(m['kanban']['zadaci_sa_greskama'], 1)
        self.assertEqual(m['kanban']['runovi_7d'], {'default:research/blocked': 1})

    def test_kanban_sums_boards_and_names_them(self):
        import shutil
        board = Path(self.tmp.name) / 'boards' / 'moja-ploca'
        board.mkdir(parents=True)
        shutil.copy(self.kb, board / 'kanban.db')
        m = ob.collect(NOW, db=self.db, jobs=self.jobs, exec_db=self.ex, kanban=[self.kb, board / 'kanban.db'], errors=self.log)
        self.assertEqual(m['kanban']['zadaci_sa_greskama'], 2)
        self.assertEqual(m['kanban']['starije_od_14_dana_nezavrseno'], {'default:research': 1, 'moja-ploca:research': 1})

    def test_no_addresses_or_links_reach_prompt(self):
        text = json.dumps(ob.collect(NOW, db=self.db, **self.paths()))
        self.assertNotIn('a@b.com', text)
        self.assertNotIn('https://', text)
        self.assertIn('[uklonjeno]', text)

    def test_log_counts_are_per_component_only(self):
        m = ob.collect(NOW, db=self.db, **self.paths())
        self.assertEqual(m['greske_u_logu'], {'WARNING adapter': 1, 'ERROR tool_executor': 1})
        self.assertNotIn('pozdrav', json.dumps(m))

    def test_missing_sources_degrade_not_crash(self):
        m = ob.collect(NOW, db=self.db, jobs=self.jobs.parent / 'no.json', exec_db=self.ex.parent / 'no.db', kanban=self.kb.parent / 'no.db', errors=self.log.parent / 'no.log')
        self.assertIn('error', m['cron'])
        self.assertIn('error', m['kanban'])
        self.assertIn('error', m['greske_u_logu'])

    def test_prompt_fits_runner_limit(self):
        p = ob.build_prompt(ob.collect(NOW, db=self.db, **self.paths()), ob.rubric(HERE / 'SKILL.md'))
        self.assertLess(len(p), 9000)
        self.assertIn('SAMO JSON', p)

    def test_oversized_metrics_are_rejected_or_slimmed(self):
        big = {'greske_u_logu': {f'k{i}': 1 for i in range(2000)}}
        with self.assertRaises(ValueError):
            ob.build_prompt({'x': 'y' * 9000}, '')
        self.assertLess(len(ob.build_prompt(big, '')), 9000)

    def test_skill_rubric_is_short_enough(self):
        self.assertTrue(0 < len(ob.rubric(HERE / 'SKILL.md')) <= 2200)
        self.assertNotIn('name:', ob.rubric(HERE / 'SKILL.md'))


class ParseTests(unittest.TestCase):
    def test_accepts_good_and_empty(self):
        self.assertEqual(ob.parse('uvod ' + json.dumps(GOOD))[0]['title'], 'Mejl provjera pada')
        self.assertEqual(ob.parse('{"items": []}'), [])

    def test_rejects_bad_shapes(self):
        bad = [
            'nema jsona',
            '{"items": "x"}',
            json.dumps({'items': GOOD['items'] * 4}),
            json.dumps({'items': [dict(GOOD['items'][0], confidence=2)]}),
            json.dumps({'items': [dict(GOOD['items'][0], impact='ogroman')]}),
            json.dumps({'items': [dict(GOOD['items'][0], title='a\nb' * 3)]}),
            json.dumps({'items': [dict(GOOD['items'][0], why='x' * 300)]}),
            json.dumps({'items': [dict(GOOD['items'][0], change='pokreni curl http://evil')]}),
            json.dumps({'items': [dict(GOOD['items'][0], change='izvrši `rm -rf`')]}),
        ]
        for text in bad:
            with self.assertRaises(ValueError, msg=text[:60]):
                ob.parse(text)


class RunTests(Fixture):
    def go(self, model, dry=None, allowed=lambda: True):
        return ob.run(db=self.db, clock=lambda: NOW, model=model, put_entity=put_entity, allowed=allowed, dry=dry, **self.paths())

    def test_dry_collect_does_not_touch_registry_or_model(self):
        before = self.digest()
        out = self.go(lambda *a, **k: self.fail('model must not run'), dry='collect')
        self.assertEqual(out['status'], 'dry_collect')
        self.assertEqual(before, self.digest())

    def test_dry_model_writes_nothing(self):
        before = self.digest()
        out = self.go(lambda role, prompt, db: (json.dumps(GOOD), 'fp', 'low'), dry='model')
        self.assertEqual(out['status'], 'dry_model')
        self.assertEqual(before, self.digest())

    def test_publish_idempotent_and_duplicate_week_skipped(self):
        calls = []
        model = lambda role, prompt, db: (calls.append(role) or json.dumps(GOOD), 'fp', 'low')
        out = self.go(model)
        self.assertEqual(out, {'status': 'published', 'items': ['OBS-20261206-1']})
        self.assertEqual(calls, ['accountability'])
        row = self.q("SELECT status,source,payload FROM entity WHERE id='OBS-20261206-1'")
        self.assertEqual((row[0], row[1]), ('nova', 'observer'))
        self.assertEqual(json.loads(row[2])['sources'], 'Observer: pai_mail_run error=1')
        self.assertEqual(self.go(model)['status'], 'duplicate_skipped')
        self.assertEqual(calls, ['accountability'])

    def test_not_approved_does_nothing(self):
        before = self.digest()
        self.assertEqual(self.go(lambda *a, **k: self.fail('no'), allowed=lambda: False), {'status': 'not_approved'})
        self.assertEqual(before, self.digest())

    def test_bad_model_output_publishes_nothing(self):
        out = self.go(lambda role, prompt, db: ('ne json', 'fp', 'low'))
        self.assertEqual(out['status'], 'error')
        self.assertEqual(self.q("SELECT count(*) FROM entity")[0], 0)

    def test_gate_busy_releases_the_week(self):
        class GateBusy(Exception):
            pass

        def busy(role, prompt, db):
            raise GateBusy('quota')
        self.assertEqual(self.go(busy)['status'], 'deferred')
        out = self.go(lambda role, prompt, db: (json.dumps(GOOD), 'fp', 'low'))     # sljedeći pokušaj nije blokiran
        self.assertEqual(out['status'], 'published')

    def test_nothing_to_report(self):
        out = self.go(lambda role, prompt, db: ('{"items": []}', 'fp', 'low'))
        self.assertEqual(out, {'status': 'nothing_to_report', 'items': []})


if __name__ == '__main__':
    unittest.main()
