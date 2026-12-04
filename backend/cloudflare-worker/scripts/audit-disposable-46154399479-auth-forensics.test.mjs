import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const script = await readFile(new URL("./audit-disposable-46154399479-auth-forensics.mjs", import.meta.url), "utf8");

test("forensic audit is restricted to SELECT and one statement", () => {
  assert.match(script, /^\s*import/m);
  assert.match(script, /\^SELECT\\b/i);
  assert.match(script, /rejected multiple SQL statements/);
});

test("forensic audit never selects credential or cryptographic secret fields", () => {
  for (const forbidden of [
    "password_hash", "password_salt_b64url", "token_sha256_hex",
    "public_key_spki_b64url", "code_sha256_hex", "throttle_key_sha256",
  ]) {
    assert.ok(!script.includes(forbidden), `Forbidden secret field referenced: ${forbidden}`);
  }
});

test("forensic audit reports only sanitized auth, device, session and grant state", () => {
  for (const marker of [
    "AUTH_FORENSIC_READ_ONLY=PASS",
    "AUTH_FORENSIC_SUMMARY=",
    "AUTH_FORENSIC_RESULT=SUCCESS",
    "secretsExcluded: true",
    "readOnly: true",
  ]) {
    assert.ok(script.includes(marker), `Missing safe audit marker: ${marker}`);
  }
});
