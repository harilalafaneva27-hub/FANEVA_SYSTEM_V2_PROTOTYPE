import sqlite3
import tempfile
import unittest
from pathlib import Path

from scripts.compare_d1_exports import compare_exports


class CompareD1ExportsTests(unittest.TestCase):
    def make_dump(self, sql: str) -> str:
        handle = tempfile.NamedTemporaryFile("w", suffix=".sql", encoding="utf-8", delete=False)
        handle.write(sql)
        handle.close()
        self.addCleanup(Path(handle.name).unlink, missing_ok=True)
        return handle.name

    def test_same_content_with_different_insertion_order_matches(self):
        a = self.make_dump("""
          CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT, amount REAL, payload BLOB);
          INSERT INTO sample VALUES(1, 'alpha', 1.5, X'00FF');
          INSERT INTO sample VALUES(2, 'beta', 2.0, X'1020');
        """)
        b = self.make_dump("""
          CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT, amount REAL, payload BLOB);
          INSERT INTO sample VALUES(2, 'beta', 2.0, X'1020');
          INSERT INTO sample VALUES(1, 'alpha', 1.5, X'00FF');
        """)
        result = compare_exports(a, b)
        self.assertEqual(result["classification"], "EXACT_CONTENT_MATCH")
        self.assertEqual(result["rows_compared"], 2)

    def test_detects_changed_value_even_when_row_count_is_unchanged(self):
        a = self.make_dump("CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO sample VALUES(1,'before');")
        b = self.make_dump("CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO sample VALUES(1,'after');")
        with self.assertRaisesRegex(RuntimeError, "Row content differs"):
            compare_exports(a, b)

    def test_detects_missing_table(self):
        a = self.make_dump("CREATE TABLE first(id INTEGER);")
        b = self.make_dump("CREATE TABLE second(id INTEGER);")
        with self.assertRaisesRegex(RuntimeError, "Table inventory differs"):
            compare_exports(a, b)

    def test_detects_schema_difference(self):
        a = self.make_dump("CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT);")
        b = self.make_dump("CREATE TABLE sample(id INTEGER PRIMARY KEY, value BLOB);")
        with self.assertRaisesRegex(RuntimeError, "schema objects differ"):
            compare_exports(a, b)

    def test_detects_autoincrement_sequence_state_difference(self):
        a = self.make_dump("""
          CREATE TABLE sample(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT);
          INSERT INTO sample(id,value) VALUES(7,'row');
        """)
        b = self.make_dump("""
          CREATE TABLE sample(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT);
          INSERT INTO sample(id,value) VALUES(7,'row');
          UPDATE sqlite_sequence SET seq=99 WHERE name='sample';
        """)
        with self.assertRaisesRegex(RuntimeError, "Row content differs for table sqlite_sequence"):
            compare_exports(a, b)

    def test_detects_null_and_blob_changes(self):
        a = self.make_dump("CREATE TABLE sample(id INTEGER, value BLOB); INSERT INTO sample VALUES(1,NULL);")
        b = self.make_dump("CREATE TABLE sample(id INTEGER, value BLOB); INSERT INTO sample VALUES(1,X'');")
        with self.assertRaisesRegex(RuntimeError, "Row content differs"):
            compare_exports(a, b)


if __name__ == "__main__":
    unittest.main()
