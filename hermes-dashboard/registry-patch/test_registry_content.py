"""Tests for the dashboard content additions to registry.py (put_entity, set_entity_status).
Run next to registry.py:  python3 test_registry_content.py   (uses a temp database; never the live registry)."""
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from registry import seed, view, put_entity, set_entity_status

PACKAGE = Path('/opt/data/migration-v2')
OPP = {'title': 'Računovodstveni servis traži podsjetnike', 'cat': 'klijent', 'fit': 80, 'goal': 'G-01', 'source': 'https://example.com', 'date': '2026-11-29'}


class ContentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / 'test.sqlite3'
        seed(self.db, PACKAGE)

    def tearDown(self):
        self.tmp.cleanup()

    def rows(self, sql, *args):
        with closing(sqlite3.connect(self.db)) as c:
            return c.execute(sql, args).fetchall()

    def test_existing_views_unchanged(self):
        owner = view(self.db, 'default')
        self.assertEqual(set(owner), {'decision', 'goal', 'memory', 'policy', 'profile', 'project'})
        put_entity(self.db, 'opportunity', 'O-1', OPP, 'research → Chief')
        self.assertEqual(set(view(self.db, 'default')), set(owner))

    def test_put_is_idempotent_and_versioned(self):
        self.assertEqual(put_entity(self.db, 'opportunity', 'O-1', OPP, 'research → Chief'), 1)
        self.assertEqual(put_entity(self.db, 'opportunity', 'O-1', OPP, 'research → Chief'), 1)
        self.assertEqual(put_entity(self.db, 'opportunity', 'O-1', dict(OPP, fit=85), 'research → Chief'), 2)
        self.assertEqual(self.rows("SELECT status, version FROM entity WHERE id='O-1'"), [('nova', 2)])
        self.assertEqual(len(self.rows("SELECT * FROM event WHERE subject='opportunity:O-1'")), 2)

    def test_update_keeps_user_status(self):
        put_entity(self.db, 'opportunity', 'O-1', OPP, 'x')
        set_entity_status(self.db, 'opportunity', 'O-1', 'odbacena', 'user:dashboard')
        put_entity(self.db, 'opportunity', 'O-1', dict(OPP, fit=90), 'x')
        self.assertEqual(self.rows("SELECT status FROM entity WHERE id='O-1'"), [('odbacena',)])

    def test_only_chief_writes_content(self):
        for actor in ('research', 'client', 'user:dashboard'):
            with self.assertRaises(PermissionError):
                put_entity(self.db, 'opportunity', 'O-1', OPP, 'x', actor)

    def test_validation(self):
        bad = [('opportunity', dict(OPP, cat='nesto')), ('opportunity', dict(OPP, fit=150)), ('opportunity', dict(OPP, fit='80')),
               ('opportunity', dict(OPP, status='uradu')), ('opportunity', {'cat': 'klijent'}), ('document', {'title': 'x', 'type': 'Memo', 'body': 'b'}),
               ('suggestion', {'title': 't', 'why': 'w', 'confidence': 2}), ('memory', {'title': 't'})]
        for kind, data in bad:
            with self.assertRaises(ValueError, msg=f'{kind} {data}'):
                put_entity(self.db, kind, 'X-1', data, 'x')
        for bad_id in ('../x', '', 'a b', 'x' * 81):
            with self.assertRaises(ValueError):
                put_entity(self.db, 'opportunity', bad_id, OPP, 'x')
        with self.assertRaises(ValueError):
            put_entity(self.db, 'opportunity', 'O-1', OPP, '  ')

    def test_cannot_overwrite_other_kinds(self):
        with self.assertRaises(ValueError):
            put_entity(self.db, 'document', 'G-01', {'title': 't', 'type': 'Brief', 'body': 'b'}, 'x')
        self.assertEqual(self.rows("SELECT kind FROM entity WHERE id='G-01'"), [('goal',)])

    def test_status_changes(self):
        put_entity(self.db, 'suggestion', 'S-1', {'title': 't', 'why': 'w', 'confidence': 0.7}, 'Chief')
        self.assertEqual(set_entity_status(self.db, 'suggestion', 'S-1', 'kasnije', 'user:dashboard'), 2)
        self.assertEqual(set_entity_status(self.db, 'suggestion', 'S-1', 'kasnije', 'user:dashboard'), 2)
        ev = json.loads(self.rows("SELECT details FROM event WHERE kind='status'")[0][0])
        self.assertEqual((ev['actor'], ev['from'], ev['to']), ('user:dashboard', 'nova', 'kasnije'))
        with self.assertRaises(ValueError): set_entity_status(self.db, 'suggestion', 'S-1', 'obrisana', 'user:dashboard')
        with self.assertRaises(PermissionError): set_entity_status(self.db, 'suggestion', 'S-1', 'nova', 'research')
        with self.assertRaises(KeyError): set_entity_status(self.db, 'suggestion', 'S-404', 'nova', 'user:dashboard')
        with self.assertRaises(ValueError): set_entity_status(self.db, 'goal', 'G-01', 'nova', 'default')

    def test_documents_default_final(self):
        put_entity(self.db, 'document', 'DOC-1', {'title': 'Izvještaj', 'type': 'Izvještaj', 'body': '# x', 'agent': 'research'}, 'research → Chief')
        self.assertEqual(self.rows("SELECT status FROM entity WHERE id='DOC-1'"), [('final',)])


if __name__ == '__main__':
    unittest.main(verbosity=2)
