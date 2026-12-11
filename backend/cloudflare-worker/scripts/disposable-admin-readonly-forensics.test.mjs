import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAdminStatusSummaryQuery,
  buildAdminSessionForensicsQuery,
  buildQuarantineAuditSummaryQuery,
} from "./disposable-admin-readonly-forensics.mjs";

test("ADMIN status summary aggregates counts without exposing principal identifiers", () => {
  const sql = buildAdminStatusSummaryQuery();
  assert.match(sql, /^SELECT\\b/i);
  assert.match(sql, /COUNT\\(\\*\\) AS admin_count/);
  assert.match(sql, /GROUP BY status/);
  assert.doesNotMatch(sql, /principal_id/i);
});

test("ADMIN session summary counts only matching unrevoked child rows and aggregates by status", () => {
  const sql = buildAdminSessionForensicsQuery();
  assert.match(sql, /^SELECT\\b/i);
  assert.match(sql, /LEFT JOIN auth_sessions s ON s\\.principal_id=p\\.principal_id AND s\\.revoked_at IS NULL/);
  assert.match(sql, /COUNT\\(s\\.principal_id\\) AS unrevoked_sessions/);
  assert.doesNotMatch(sql, /COUNT\\(\\s*\\*\\s*\\)/i);
  assert.match(sql, /GROUP BY p\\.status/);
  assert.doesNotMatch(sql, /SELECT p\\.principal_id/i);
});

test("quarantine audit summary returns only aggregate event counts", () => {
  const sql = buildQuarantineAuditSummaryQuery();
  assert.match(sql, /^SELECT\\b/i);
  assert.match(sql, /COUNT\\(\\*\\) AS event_count/);
  assert.match(sql, /GROUP BY event_type,outcome/);
  assert.doesNotMatch(sql, /metadata_json|principal_id/i);
});
