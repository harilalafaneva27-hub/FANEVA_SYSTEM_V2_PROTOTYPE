import test from "node:test";
import assert from "node:assert/strict";
import { buildAdminSessionForensicsQuery } from "./disposable-admin-readonly-forensics.mjs";

test("ADMIN session forensic query counts only matching unrevoked child rows", () => {
  const sql = buildAdminSessionForensicsQuery();
  assert.match(sql, /^SELECT\\b/i);
  assert.match(sql, /LEFT JOIN auth_sessions s ON s\\.principal_id=p\\.principal_id AND s\\.revoked_at IS NULL/);
  assert.match(sql, /COUNT\\(s\\.principal_id\\) AS unrevoked_count/);
  assert.doesNotMatch(sql, /COUNT\\(\\s*\\*\\s*\\)/i);
  assert.match(sql, /GROUP BY p\\.principal_id/);
});
