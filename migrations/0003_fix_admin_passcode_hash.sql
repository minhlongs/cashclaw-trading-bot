-- Migration: 0003 — Historical migration replacing legacy plaintext admin passcode with SHA-256 hash.
-- Plaintext redacted; this legacy default hash is rejected fail-closed at login by verifyPasscode().
UPDATE users
SET passcode_hash = '74be90edbcf3fe38027d7827de8ef1eeb949aac658607e78bb798774ca3e23a7:admin@cashclaw.app'
WHERE email = 'admin@cashclaw.app';
