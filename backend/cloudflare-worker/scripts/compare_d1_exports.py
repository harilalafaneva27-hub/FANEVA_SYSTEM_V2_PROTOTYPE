#!/usr/bin/env python3
"""Compare two SQLite-compatible D1 export snapshots without printing row data."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import sys
from pathlib import Path


def open_dump(path: str) -> sqlite3.Connection:
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript(Path(path).read_text(encoding="utf-8"))
    integrity = db.execute("PRAGMA integrity_check").fetchone()[0]
    if integrity != "ok":
        raise RuntimeError(f"SQLite integrity_check failed for {Path(path).name}")
    violations = db.execute("PRAGMA foreign_key_check").fetchmany(1)
    if violations:
        raise RuntimeError(f"SQLite foreign_key_check failed for {Path(path).name}")
    return db


def user_tables(db: sqlite3.Connection) -> list[str]:
    return [row[0] for row in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' "
        "AND (name NOT LIKE 'sqlite_%' OR name='sqlite_sequence') " 
        "AND name NOT LIKE '_cf_%' ORDER BY name"
    )]


def schema_signature(db: sqlite3.Connection) -> list[tuple]:
    return list(db.execute(
        "SELECT type,name,tbl_name,COALESCE(sql,'') FROM sqlite_master "
        "WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' "
        "ORDER BY type,name,tbl_name"
    ))


def column_signature(db: sqlite3.Connection, table: str) -> list[tuple]:
    escaped = table.replace('"', '""')
    return list(db.execute(f'PRAGMA table_info("{escaped}")'))


def value_token(value: object) -> list[str]:
    if value is None:
        return ["null", ""]
    if isinstance(value, bytes):
        return ["blob", value.hex()]
    if isinstance(value, int):
        return ["integer", str(value)]
    if isinstance(value, float):
        return ["real", value.hex()]
    if isinstance(value, str):
        return ["text", value.encode("utf-8", "surrogatepass").hex()]
    raise TypeError(f"Unsupported SQLite value type: {type(value).__name__}")


def table_digest(db: sqlite3.Connection, table: str) -> tuple[int, str]:
    escaped = table.replace('"', '""')
    columns = [row[1] for row in column_signature(db, table)]
    if not columns:
        raise RuntimeError(f"Table has no visible columns: {table}")
    order = ", ".join(
        f'typeof("{col.replace(chr(34), chr(34)*2)}"), '
        f'hex(CAST("{col.replace(chr(34), chr(34)*2)}" AS BLOB))'
        for col in columns
    )
    cursor = db.execute(f'SELECT * FROM "{escaped}" ORDER BY {order}')
    digest = hashlib.sha256()
    count = 0
    for row in cursor:
        payload = json.dumps(
            [value_token(value) for value in row],
            ensure_ascii=True,
            separators=(",", ":"),
        ).encode("ascii")
        digest.update(len(payload).to_bytes(8, "big"))
        digest.update(payload)
        count += 1
    return count, digest.hexdigest()


def compare_exports(backup_path: str, live_path: str) -> dict:
    backup = open_dump(backup_path)
    live = open_dump(live_path)
    try:
        backup_tables = user_tables(backup)
        live_tables = user_tables(live)
        if backup_tables != live_tables:
            raise RuntimeError("Table inventory differs between encrypted backup and fresh live export.")

        if schema_signature(backup) != schema_signature(live):
            raise RuntimeError("SQLite schema objects differ between backup and fresh live export.")

        compared = 0
        for table in backup_tables:
            if column_signature(backup, table) != column_signature(live, table):
                raise RuntimeError(f"Column definitions differ for table {table}.")
            backup_count, backup_hash = table_digest(backup, table)
            live_count, live_hash = table_digest(live, table)
            if backup_count != live_count or backup_hash != live_hash:
                raise RuntimeError(f"Row content differs for table {table}.")
            compared += backup_count

        return {
            "classification": "EXACT_CONTENT_MATCH",
            "tables_compared": len(backup_tables),
            "rows_compared": compared,
            "row_contents_logged": False,
            "backup_integrity": "PASS",
            "live_export_integrity": "PASS",
        }
    finally:
        backup.close()
        live.close()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: compare_d1_exports.py BACKUP.sql FRESH_LIVE.sql")
    try:
        result = compare_exports(sys.argv[1], sys.argv[2])
    except Exception as exc:
        print(f"D1_EXPORT_CONTENT_COMPARISON=FAIL ({type(exc).__name__}: {exc})", file=sys.stderr)
        raise SystemExit(1)
    print("D1_EXPORT_CONTENT_COMPARISON=PASS")
    print("D1_EXPORT_CONTENT_COMPARISON_JSON=" + json.dumps(result, sort_keys=True))
