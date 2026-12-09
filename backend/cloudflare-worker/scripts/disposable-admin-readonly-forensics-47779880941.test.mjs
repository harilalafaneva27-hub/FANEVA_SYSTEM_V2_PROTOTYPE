import test from "node:test";
import assert from "node:assert/strict";
import { buildAdminSessionForensicsQuery } from "./disposable-admin-readonly-forensics-47779880941.mjs";

test("target ADMIN forensic query counts only unrevoked session child rows", () => {
  const sql = buildAdminSessionForensicsQuery();
  assert.match(sql, /^SELECT\\b/i);
  assert.match(sql, /LEFT JOIN auth_sessions s ON s\\.principal_id=p\\.principal_id AND s\\.revoked_at IS NULL/);
  assert.match(sql, /COUNT\\(s\\.principal_id\\) AS unrevoked_count/);
  assert.match(sql, /LEFT JOIN device_registry d ON d\\.device_id=s\\.device_id/);
  assert.match(sql, /active_matching_device_key_count/);
  assert.doesNotMatch(sql, /COUNT\\(\\s*\\*\\s*\\)/i);
  assert.doesNotMatch(sql, /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER)\\b/i);
});
