"""Tests for pai_conversation.py. Run next to registry.py and pai_conversation.py (temp databases only)."""
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path

from registry import ZONE, seed, put_entity, record_checkin, set_day_status
import pai_conversation as pc

PACKAGE = Path('/opt/data/migration-v2')


def at(day, hh, mm):
    return lambda: datetime.fromisoformat(f'{day}T{hh:02d}:{mm:02d}:00').replace(tzinfo=ZONE)


class Sender:
    def __init__(self, fail=False):
        self.sent, self.fail = [], fail

    def __call__(self, text):
        if self.fail:
            raise TimeoutError
        self.sent.append(text)
        return str(100 + len(self.sent))


class ConversationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / 'r.sqlite3'
        seed(self.db, PACKAGE)
        self.day = '2026-11-30'

    def tearDown(self):
        self.tmp.cleanup()

    def go(self, slot, hh, mm, send=None, allowed=True):
        send = send or Sender()
        out = pc.run(slot, db=self.db, clock=at(self.day, hh, mm), send=send, allowed=lambda: allowed)
        return out, send

    def test_greeting_personal_once_per_day(self):
        record_checkin(self.db, '2026-11-29', {6: 'demo podsjetnika'})
        out, s = self.go('greet', 10, 0)
        self.assertEqual(out['delivery'], 'sent')
        self.assertIn('Dobro jutro, Vladane', s.sent[0])
        self.assertIn('demo podsjetnika', s.sent[0])
        self.assertNotIn('Osnovni blok', s.sent[0])
        self.assertEqual(self.go('greet', 10, 2)[0]['delivery'], 'duplicate')

    def test_outside_window_and_paused(self):
        self.assertEqual(self.go('greet', 10, 7)[0]['delivery'], 'outside_window')
        self.assertEqual(self.go('greet', 10, 0, allowed=False)[0]['delivery'], 'paused')

    def test_no_greeting_or_reminder_after_start(self):
        set_day_status(self.db, self.day, 'started')
        self.assertEqual(self.go('greet', 10, 0)[0]['delivery'], 'skipped')
        self.assertEqual(self.go('remind', 12, 0)[0]['delivery'], 'skipped')

    def test_single_reminder_only_without_answer(self):
        out, s = self.go('remind', 12, 0)
        self.assertEqual(out['delivery'], 'sent')
        self.assertIn('danas pauza', s.sent[0])

    def test_day_off_silences_everything(self):
        set_day_status(self.db, self.day, 'off')
        put_entity(self.db, 'opportunity', 'O-1', {'title': 't', 'cat': 'trend'}, 'x')
        for slot, hh, mm in (('greet', 10, 0), ('remind', 12, 0), ('news', 13, 0), ('afternoon', 17, 0), ('checkin', 21, 30)):
            self.assertEqual(self.go(slot, hh, mm)[0]['delivery'], 'skipped', slot)

    def test_afternoon_only_if_worked(self):
        self.assertEqual(self.go('afternoon', 17, 0)[0]['delivery'], 'skipped')
        self.day = '2026-12-01'
        set_day_status(self.db, self.day, 'started')
        out, s = self.go('afternoon', 17, 1)
        self.assertEqual(out['delivery'], 'sent')
        self.assertIn('spreman da nastavimo', s.sent[0])

    def test_news_counts_announces_once(self):
        put_entity(self.db, 'opportunity', 'O-1', {'title': 'a', 'cat': 'trend'}, 'x')
        put_entity(self.db, 'opportunity', 'O-2', {'title': 'b', 'cat': 'posao'}, 'x')
        put_entity(self.db, 'suggestion', 'S-1', {'title': 's', 'why': 'w'}, 'x')
        out, s = self.go('news', 13, 0)
        self.assertEqual(out['delivery'], 'sent')
        self.assertIn('2 nove prilike', s.sent[0])
        self.assertIn('1 ideja', s.sent[0])
        self.assertEqual(self.go('news', 19, 30)[0]['delivery'], 'skipped')
        put_entity(self.db, 'document', 'DOC-1', {'title': 'r', 'type': 'Izvještaj', 'body': 'b'}, 'x')
        self.day = '2026-12-01'
        out, s = self.go('news', 19, 31)
        self.assertIn('1 izvještaj', s.sent[0])
        self.assertNotIn('prilik', s.sent[0])

    def test_news_not_marked_when_send_fails(self):
        put_entity(self.db, 'opportunity', 'O-1', {'title': 'a', 'cat': 'trend'}, 'x')
        out, _ = self.go('news', 13, 0, send=Sender(fail=True))
        self.assertEqual(out['delivery'], 'uncertain')
        from registry import unannounced
        self.assertEqual(len(unannounced(self.db)), 1)

    def test_checkin_variants(self):
        out, s = self.go('checkin', 21, 30)
        self.assertIn('nismo radili', s.sent[0])
        self.day = '2026-12-01'
        set_day_status(self.db, self.day, 'started')
        out, s = self.go('checkin', 21, 30)
        self.assertIn('2 minuta', s.sent[0])
        self.day = '2026-12-02'
        record_checkin(self.db, self.day, {i: 'x' for i in range(1, 7)})
        self.assertEqual(self.go('checkin', 21, 30)[0]['delivery'], 'skipped')

    def test_protected_window(self):
        pc.SLOTS['news'] = [(15, 0)]
        try:
            self.assertEqual(self.go('news', 15, 0)[0]['delivery'], 'protected_window')
        finally:
            pc.SLOTS['news'] = [(13, 0), (19, 30)]

    def test_dry_run_records_nothing(self):
        out = pc.run('greet', db=self.db, clock=at(self.day, 10, 0), send=None, allowed=lambda: True, dry_run=True)
        self.assertEqual(out['delivery'], 'dry_run')
        with closing(sqlite3.connect(self.db)) as c:
            self.assertFalse(c.execute("SELECT 1 FROM sqlite_master WHERE name='pai_conv_delivery'").fetchone())

    def test_plural(self):
        self.assertEqual([pc.plural(n, ('ideja', 'ideje', 'ideja')) for n in (1, 2, 5, 11, 21, 22)], ['ideja', 'ideje', 'ideja', 'ideja', 'ideja', 'ideje'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
