/**
 * Seed or rotate the initial admin user for CashClaw.
 *
 * Usage:
 *   ADMIN_PASSCODE='<min-12-char-passcode>' npx tsx scripts/seed-admin.ts
 *   npx tsx scripts/seed-admin.ts --generate
 *
 * Optional:
 *   ADMIN_EMAIL='admin@example.com' (defaults to admin@cashclaw.app)
 *
 * Apply the generated SQL via wrangler d1 execute.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodeCrypto = require('crypto') as typeof import('crypto');

const MIN_PASSCODE_LENGTH = 12;

function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

function resolvePasscode(): { passcode: string; generated: boolean } {
  const envPasscode = process.env.ADMIN_PASSCODE;
  if (envPasscode !== undefined && envPasscode.length > 0) {
    if (envPasscode !== envPasscode.trim()) {
      throw new Error('ADMIN_PASSCODE must not have leading or trailing whitespace.');
    }
    if (envPasscode.length < MIN_PASSCODE_LENGTH) {
      throw new Error(`ADMIN_PASSCODE must be at least ${MIN_PASSCODE_LENGTH} characters long.`);
    }
    return { passcode: envPasscode, generated: false };
  }

  if (process.argv.includes('--generate')) {
    const bytes = nodeCrypto.randomBytes(18);
    const generatedPasscode = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return { passcode: generatedPasscode, generated: true };
  }

  throw new Error(
    'Missing ADMIN_PASSCODE environment variable. Set ADMIN_PASSCODE (min 12 chars) or pass --generate to create a random passcode.'
  );
}

function resolveEmail(): string {
  const email = (process.env.ADMIN_EMAIL ?? 'admin@cashclaw.app').toLowerCase().trim();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) {
    throw new Error('ADMIN_EMAIL must be a valid email address.');
  }
  return email;
}

const userId = nodeCrypto.randomUUID();
const email = resolveEmail();
const { passcode, generated } = resolvePasscode();
const now = Math.floor(Date.now() / 1000);

// Hash passcode with SHA-256 + salt (email as salt) to match auth verification.
const salt = email;
const hash = nodeCrypto.createHash('sha256').update(`${salt}:${passcode}`).digest('hex') as string;
const passcodeHash = `${hash}:${salt}`;

const statementSql = `INSERT INTO users (id, email, display_name, locale, passcode_hash, created_at, updated_at)
VALUES (
  '${sqlEscape(userId)}',
  '${sqlEscape(email)}',
  'Admin',
  'vi',
  '${sqlEscape(passcodeHash)}',
  ${now},
  ${now}
)
ON CONFLICT(email) DO UPDATE SET
  passcode_hash = excluded.passcode_hash,
  updated_at = excluded.updated_at;`;

const displaySql = `-- Seed/rotate admin user for CashClaw (passcode is SHA-256 hashed)\n${statementSql}`;
const singleLineSql = statementSql.replace(/\s+/g, ' ').trim();

console.log('Generated SQL:');
console.log(displaySql);
console.log(`\nUser ID: ${userId}`);
console.log(`Email: ${email}`);
console.log(`Passcode hash: ${passcodeHash}`);
if (generated) {
  console.error('\n[ONE-TIME GENERATED PASSCODE — store in your secret manager immediately]:');
  console.error(passcode);
}
console.log('\nApply with: npx wrangler d1 execute cashclaw-db --command="' + singleLineSql + '" --remote');
