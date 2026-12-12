// Shared auth utilities — session IDs, passcode hashing, cookie parsing.
// Uses Web Crypto API (available on Cloudflare Workers + Node 18+).

/**
 * Hash a passcode with SHA-256 using email as salt.
 * Returns "hash:salt" format for storage.
 */
export async function hashPasscode(email: string, passcode: string): Promise<string> {
  const salt = email.toLowerCase().trim();
  const data = new TextEncoder().encode(`${salt}:${passcode}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hashHex}:${salt}`;
}

// Publicly committed legacy default admin passcode hash from migration 0003.
// Must never be accepted for login; operators must rotate via scripts/seed-admin.ts.
const COMPROMISED_DEFAULT_PASSCODE_HASHES = [
  '74be90edbcf3fe38027d7827de8ef1eeb949aac658607e78bb798774ca3e23a7:admin@cashclaw.app',
] as const;

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

/**
 * Returns true if a stored passcode hash matches a known publicly committed default.
 */
export function isCompromisedDefaultPasscodeHash(storedHash: string): boolean {
  for (const compromised of COMPROMISED_DEFAULT_PASSCODE_HASHES) {
    if (constantTimeEqual(storedHash, compromised)) return true;
  }
  return false;
}

/**
 * Verify a passcode against a stored hash.
 * Stored format: "hexhash:salt" where salt = email.
 * Fails closed if the stored hash is a known publicly committed default.
 */
export async function verifyPasscode(email: string, passcode: string, storedHash: string): Promise<boolean> {
  if (isCompromisedDefaultPasscodeHash(storedHash)) return false;
  const expected = await hashPasscode(email, passcode);
  return constantTimeEqual(expected, storedHash);
}

/**
 * Generate a cryptographically secure session ID.
 * Uses crypto.randomUUID() (128-bit entropy, available on CF Workers).
 */
export function generateSessionId(): string {
  return `sess_${crypto.randomUUID()}`;
}

/**
 * Parse session_id from request cookie header.
 * Consistent across all auth endpoints.
 */
export function parseSessionCookie(req: Request): string | null {
  const cookieHeader = req.headers.get('cookie');
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)session_id=([^;]+)/);
  return match?.[1] ?? null;
}
