#!/usr/bin/env python3
import hashlib, json, sqlite3, sys
sql_path, manifest_path = sys.argv[1:3]
with open(manifest_path, encoding="utf-8") as f:
    manifest = json.load(f)
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys=ON")
with open(sql_path, "rb") as f:
    sql_bytes = f.read()
if hashlib.sha256(sql_bytes).hexdigest() != manifest.get("contentSha256"):
    raise SystemExit("Backup SQL SHA-256 does not match manifest")
if manifest.get("databaseName") != "faneva-v2-disposable-20261121" or manifest.get("databaseId") != "6463c2a0-62bd-4ca7-834c-e5fedd8e5d98":
    raise SystemExit("Backup manifest target identity mismatch")
db.executescript(sql_bytes.decode("utf-8"))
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
actual = set(db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name").fetchall())
expected = {(x["type"],x["name"],x["tbl_name"],x["sql"]) for x in manifest["schemaObjects"]}
if actual != expected:
    raise SystemExit("Restored schema does not match source schema")
print("LOCAL_SQLITE_INTEGRITY=PASS")
print("LOCAL_FOREIGN_KEY_CHECK=PASS")
print("LOCAL_SCHEMA_MATCH=PASS")
print("LOCAL_ROW_COUNTS_MATCH=PASS")
