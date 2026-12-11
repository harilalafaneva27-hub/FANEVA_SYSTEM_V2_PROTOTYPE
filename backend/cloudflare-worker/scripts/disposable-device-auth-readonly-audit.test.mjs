import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDeviceStatusSummaryQuery,
  buildAdminSessionDeviceSummaryQuery,
} from "./disposable-device-auth-readonly-audit.mjs";

test("device status query is SELECT-only and aggregates without device identifiers or keys", () => {
  const sql = buildDeviceStatusSummaryQuery();
  assert.match(sql, /^SELECT\\b/i);
  assert.match(sql, /COUNT\\(\\*\\) AS device_count/);
  assert.match(sql, /GROUP BY status/);
  assert.doesNotMatch(sql, /device_id|public_key|principal_id/i);
});

test("ADMIN session/device query reports only grouped status and key-version diagnostics", () => {
  const sql = buildAdminSessionDeviceSummaryQuery();
  assert.match(sql, /^SELECT\\b/i);
  assert.match(sql, /LEFT JOIN auth_sessions/);
  assert.match(sql, /LEFT JOIN device_registry/);
  assert.match(sql, /s\\.revoked_at IS NULL/);
  assert.match(sql, /s\\.expires_at>unixepoch\\(\\)/);
  assert.match(sql, /active_matching_key_sessions/);
  assert.match(sql, /sessions_missing_device_record/);
  assert.match(sql, /active_key_version_mismatches/);
  assert.doesNotMatch(sql, /SELECT p\\.principal_id|SELECT d\\.device_id|public_key_spki/i);
});
