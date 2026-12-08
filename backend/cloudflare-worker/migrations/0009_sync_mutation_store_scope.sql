PRAGMA foreign_keys = ON;

-- Server-derived authorization scope for authenticated mutation readback.
-- Historical rows intentionally remain NULL: their scope cannot be proven
-- from the old idempotency record alone and must fail closed at readback.
ALTER TABLE sync_mutations
  ADD COLUMN store_scope_json TEXT
  CHECK (
    store_scope_json IS NULL OR (
      json_valid(store_scope_json)
      AND json_type(store_scope_json) = 'array'
      AND json_array_length(store_scope_json) BETWEEN 1 AND 5
    )
  );

CREATE TRIGGER IF NOT EXISTS trg_sync_mutations_store_scope_immutable
BEFORE UPDATE OF store_scope_json ON sync_mutations
WHEN OLD.store_scope_json IS NOT NEW.store_scope_json
BEGIN
  SELECT RAISE(ABORT, 'SYNC_MUTATION_SCOPE_IMMUTABLE');
END;

CREATE INDEX IF NOT EXISTS idx_sync_mutations_scope_lookup
  ON sync_mutations(principal_id, device_id, idempotency_key);
