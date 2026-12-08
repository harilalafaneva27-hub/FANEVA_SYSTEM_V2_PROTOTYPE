#!/usr/bin/env python3
import json, sqlite3, sys
sql_path, manifest_path = sys.argv[1:3]
with open(manifest_path, encoding="utf-8") as f:
    manifest = json.load(f)
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys=ON")
with open(sql_path, encoding="utf-8") as f:
    db.executescript(f.read())
if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
    raise SystemExit("SQLite integrity_check failed")
violations = db.execute("PRAGMA foreign_key_check").fetchall()
if violations:
    raise SystemExit("SQLite foreign_key_check failed: " + repr(violations[:10]))
for table, expected in manifest["tables"].items():
    escaped = table.replace('"', '""')
    actual = db.execute('SELECT COUNT(*) FROM "' + escaped + '"').fetchone()[0]
    if actual != expected:
        raise SystemExit("Row count mismatch for " + table)
actual = set(db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").fetchall())
expected = {(x["type"],x["name"],x["tbl_name"],x["sql"]) for x in manifest["schemaObjects"]}
if actual != expected:
    raise SystemExit("Restored schema does not match source schema")
print("LOCAL_SQLITE_INTEGRITY=PASS")
print("LOCAL_FOREIGN_KEY_CHECK=PASS")
print("LOCAL_SCHEMA_MATCH=PASS")
print("LOCAL_ROW_COUNTS_MATCH=PASS")
