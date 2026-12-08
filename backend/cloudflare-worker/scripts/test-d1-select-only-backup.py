#!/usr/bin/env python3
"""Offline regression fixtures for the read-only allowlist D1 backup verifier/export contract.

No network, Cloudflare credentials, or D1 database is used by this test.
"""
import hashlib
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent
VERIFIER = ROOT / "verify-d1-select-only-backup.py"
EXPORTER = ROOT / "d1-select-only-backup.mjs"
DB_NAME = "faneva-v2-disposable-20261121"
DB_ID = "6463c2a0-62bd-4ca7-834c-e5fedd8e5d98"

FIXTURE_SQL = """-- deterministic offline fixture
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE parent (
  tenant TEXT NOT NULL,
  code INTEGER NOT NULL,
  PRIMARY KEY (tenant, code)
) WITHOUT ROWID;
CREATE TABLE records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant TEXT NOT NULL,
  payload BLOB,
  optional_text TEXT,
  label TEXT NOT NULL,
  generated_lower TEXT GENERATED ALWAYS AS (lower(label)) STORED,
  FOREIGN KEY (tenant) REFERENCES tenants(name)
);
CREATE TABLE tenants (name TEXT PRIMARY KEY);
CREATE TABLE empty_table (id INTEGER PRIMARY KEY, note TEXT);
CREATE TABLE audit_log (message TEXT);
INSERT INTO tenants(name) VALUES ('tenant-a');
INSERT INTO parent(tenant,code) VALUES ('tenant-a',1),('tenant-a',2);
INSERT INTO records(tenant,payload,optional_text,label)
  VALUES ('tenant-a',X'00FF10',NULL,'MiXeD O''Reilly'),
         ('tenant-a',X'', 'line one' || char(10) || 'line two', 'SECOND');
INSERT INTO audit_log(message) VALUES ('fixture-loaded');
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence(name,seq) VALUES ('records',9);
COMMIT;
CREATE VIEW record_labels AS SELECT id, generated_lower FROM records;
CREATE TRIGGER records_audit AFTER INSERT ON records
BEGIN INSERT INTO audit_log(message) VALUES ('inserted:' || NEW.id); END;
"""

def make_manifest(sql_bytes, row_overrides=None, identity=None):
    import sqlite3
    db = sqlite3.connect(":memory:")
    db.executescript(sql_bytes.decode("utf-8"))
    objects = db.execute(
        "SELECT type,name,tbl_name,sql FROM sqlite_master "
        "WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' "
        "ORDER BY type,name"
    ).fetchall()
    tables = {}
    for (kind, name, _tbl, _sql) in objects:
        if kind == "table":
            tables[name] = db.execute(
                'SELECT COUNT(*) FROM "' + name.replace('"', '""') + '"'
            ).fetchone()[0]
    db.close()
    if row_overrides:
        tables.update(row_overrides)
    return {
        "format": "FANEVA_D1_READ_ONLY_ALLOWLIST_SQL_V1",
        "databaseName": DB_NAME if identity is None else identity[0],
        "databaseId": DB_ID if identity is None else identity[1],
        "contentSha256": hashlib.sha256(sql_bytes).hexdigest(),
        "schemaObjects": [
            {"type": x[0], "name": x[1], "tbl_name": x[2], "sql": x[3]}
            for x in objects
        ],
        "tables": tables,
    }

class BackupFixtureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.sql_path = pathlib.Path(self.tmp.name) / "fixture.sql"
        self.manifest_path = pathlib.Path(self.tmp.name) / "manifest.json"
        self.sql_bytes = FIXTURE_SQL.encode("utf-8")
        self.sql_path.write_bytes(self.sql_bytes)

    def run_verifier(self, manifest):
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        return subprocess.run(
            [sys.executable, str(VERIFIER), str(self.sql_path), str(self.manifest_path)],
            text=True, capture_output=True, check=False,
        )

    def test_restores_composite_pk_without_rowid_autoincrement_generated_blob_null_text_empty_view_trigger(self):
        result = self.run_verifier(make_manifest(self.sql_bytes))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for marker in (
            "LOCAL_SQLITE_INTEGRITY=PASS",
            "LOCAL_FOREIGN_KEY_CHECK=PASS",
            "LOCAL_SCHEMA_MATCH=PASS",
            "LOCAL_ROW_COUNTS_MATCH=PASS",
        ):
            self.assertIn(marker, result.stdout)

    def test_rejects_embedded_nul_text_contract_in_exporter(self):
        source = EXPORTER.read_text(encoding="utf-8")
        self.assertIn("instr(", source)
        self.assertIn("char(0)", source)
        self.assertIn("Embedded NUL in TEXT", source)

    def test_rejects_content_checksum_mismatch(self):
        manifest = make_manifest(self.sql_bytes)
        manifest["contentSha256"] = "0" * 64
        result = self.run_verifier(manifest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("SHA-256", result.stderr)

    def test_rejects_wrong_database_identity(self):
        manifest = make_manifest(self.sql_bytes, identity=("wrong-db", DB_ID))
        result = self.run_verifier(manifest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("identity mismatch", result.stderr)

    def test_rejects_row_count_mismatch(self):
        manifest = make_manifest(self.sql_bytes, row_overrides={"records": 999})
        result = self.run_verifier(manifest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Row count mismatch", result.stderr)

    def test_rejects_schema_mismatch(self):
        manifest = make_manifest(self.sql_bytes)
        manifest["schemaObjects"] = []
        result = self.run_verifier(manifest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("schema does not match", result.stderr)

    def test_exporter_end_to_end_against_mock_d1_api(self):
        import os
        mock = ROOT / "mock-d1-api.mjs"
        output = pathlib.Path(self.tmp.name) / "export.sql"
        manifest_path = pathlib.Path(self.tmp.name) / "export.manifest.json"
        env = os.environ.copy()
        env["CLOUDFLARE_ACCOUNT_ID"] = "b348dbb1c44604771fe12727de99b560"
        env["CLOUDFLARE_API_TOKEN"] = "offline-fixture-token"
        result = subprocess.run(
            ["node", "--import", str(mock), str(EXPORTER), str(output), str(manifest_path)],
            text=True, capture_output=True, check=False, env=env, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("READ_ONLY_ALLOWLIST_EXPORT=PASS", result.stdout)
        self.assertIn("TWO_PASS_CONTENT_STABILITY=PASS", result.stdout)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest["tables"]["records"], 2)
        self.assertEqual(manifest["tables"]["empty_table"], 0)
        restored = subprocess.run(
            [sys.executable, str(VERIFIER), str(output), str(manifest_path)],
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(restored.returncode, 0, restored.stdout + restored.stderr)
        for marker in (
            "LOCAL_SQLITE_INTEGRITY=PASS",
            "LOCAL_FOREIGN_KEY_CHECK=PASS",
            "LOCAL_SCHEMA_MATCH=PASS",
            "LOCAL_ROW_COUNTS_MATCH=PASS",
        ):
            self.assertIn(marker, restored.stdout)

    def test_exporter_rejects_sqlite_sequence_change_between_passes(self):
        import os
        mock = ROOT / "mock-d1-api.mjs"
        output = pathlib.Path(self.tmp.name) / "sequence-change.sql"
        manifest_path = pathlib.Path(self.tmp.name) / "sequence-change.manifest.json"
        env = os.environ.copy()
        env["CLOUDFLARE_ACCOUNT_ID"] = "b348dbb1c44604771fe12727de99b560"
        env["CLOUDFLARE_API_TOKEN"] = "offline-fixture-token"
        env["MOCK_D1_SEQUENCE_MUTATE"] = "1"
        result = subprocess.run(
            ["node", "--import", str(mock), str(EXPORTER), str(output), str(manifest_path)],
            text=True, capture_output=True, check=False, env=env, timeout=30,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("sqlite_sequence changed during export", result.stderr)
        self.assertFalse(manifest_path.exists())

    def test_mock_rejects_non_allowlisted_pragmas_and_mutations(self):
        mock = ROOT / "mock-d1-api.mjs"
        script = """
const cases = [
  "PRAGMA foreign_keys=ON",
  "PRAGMA table_info(records)",
  "DELETE FROM records",
  "CREATE TABLE unsafe(id INTEGER)"
];
for (const sql of cases) {
  const r = await fetch("https://api.cloudflare.com/client/v4/accounts/b348dbb1c44604771fe12727de99b560/d1/database/6463c2a0-62bd-4ca7-834c-e5fedd8e5d98/query", {
    method: "POST", headers: {authorization: "Bearer fixture", "content-type": "application/json"},
    body: JSON.stringify({sql})
  });
  if (r.status !== 400) throw new Error("unsafe statement was not rejected: " + sql);
}
const ok = await fetch("https://api.cloudflare.com/client/v4/accounts/b348dbb1c44604771fe12727de99b560/d1/database/6463c2a0-62bd-4ca7-834c-e5fedd8e5d98/query", {
  method: "POST", headers: {authorization: "Bearer fixture", "content-type": "application/json"},
  body: JSON.stringify({sql: 'PRAGMA table_xinfo("records")'})
});
if (ok.status !== 200) throw new Error("documented table_xinfo PRAGMA was rejected");
"""
        result = subprocess.run(
            ["node", "--import", str(mock), "--input-type=module", "-e", script],
            text=True, capture_output=True, check=False, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_exporter_keeps_read_only_and_two_pass_guards(self):
        source = EXPORTER.read_text(encoding="utf-8")
        self.assertIn("function readOnlyStatement(sql)", source)
        self.assertIn("TWO_PASS_CONTENT_STABILITY=PASS", source)
        self.assertIn("D1 contents changed during export", source)
        self.assertIn("VIRTUAL\\s+TABLE", source)
        self.assertIn('query("PRAGMA table_xinfo(" + qi(table.name) + ")")', source)

if __name__ == "__main__":
    unittest.main(verbosity=2)
