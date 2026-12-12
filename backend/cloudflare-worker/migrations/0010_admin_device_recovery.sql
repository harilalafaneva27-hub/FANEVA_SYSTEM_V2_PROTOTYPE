PRAGMA foreign_keys = ON;

-- One outstanding recovery challenge at a time. Only a SHA-256 digest of the
-- 256-bit one-time code is stored. Challenges are bound to one existing ADMIN
-- principal and one exact PENDING device. This table never creates principals.
CREATE TABLE IF NOT EXISTS admin_device_recovery_challenges (
  recovery_id TEXT PRIMARY KEY NOT NULL,
  code_sha256_hex TEXT NOT NULL UNIQUE CHECK (length(code_sha256_hex) = 64),
  principal_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ISSUED','CONSUMED','LOCKED')),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  consumed_at INTEGER,
  CHECK (expires_at = issued_at + 900),
  CHECK ((status='CONSUMED' AND consumed_at IS NOT NULL) OR
         (status!='CONSUMED' AND consumed_at IS NULL)),
  FOREIGN KEY (principal_id) REFERENCES auth_principals(principal_id),
  FOREIGN KEY (device_id) REFERENCES device_registry(device_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_device_recovery_single_issued
  ON admin_device_recovery_challenges(status) WHERE status='ISSUED';
CREATE INDEX IF NOT EXISTS idx_admin_device_recovery_target
  ON admin_device_recovery_challenges(device_id, principal_id, expires_at);
