#!/usr/bin/env node
/**
 * migrate-to-server.mjs
 * One-time credential migration: local multigravity-elysium → remote server.
 *
 * What it does:
 *  1. Exports all accounts from the LOCAL running dashboard (port 39281)
 *  2. Decrypts the bundle locally
 *  3. POSTs to the server via SSH tunnel so the server can:
 *     - INSERT new accounts (not on server yet)
 *     - UPDATE refresh tokens for existing accounts (expired/reworked)
 *
 * Usage:
 *   node migrate-to-server.mjs
 */

import { execSync } from 'child_process';
import { scryptSync, createDecipheriv } from 'crypto';

const LOCAL_URL  = 'http://localhost:39281';
const PASSWORD   = 'migrate2026';

// ── Step 1: Export from local ────────────────────────────────────────────────
console.log('\n[1/3] Exporting from local dashboard...');
const exportRes = await fetch(`${LOCAL_URL}/api/accounts/export`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: PASSWORD }),
});

if (!exportRes.ok) {
  const err = await exportRes.text();
  throw new Error(`Export failed (${exportRes.status}): ${err}`);
}

const { bundle } = await exportRes.json();
console.log(`✓ Got encrypted bundle (${bundle.length} chars)`);

// ── Step 2: Decode the bundle locally to see what we're migrating ────────────
console.log('\n[2/3] Decrypting bundle to preview accounts...');
const raw      = Buffer.from(bundle, 'base64');
const salt     = raw.subarray(0, 16);
const iv       = raw.subarray(16, 28);
const authTag  = raw.subarray(28, 44);
const ctext    = raw.subarray(44);
const key      = scryptSync(PASSWORD, salt, 32);
const decipher = createDecipheriv('aes-256-gcm', key, iv);
decipher.setAuthTag(authTag);
const plain    = Buffer.concat([decipher.update(ctext), decipher.final()]).toString('utf8');
const payload  = JSON.parse(plain);

console.log(`✓ Bundle contains ${payload.accounts.length} accounts:`);
for (const a of payload.accounts) {
  console.log(`   • ${a.email}  (tier: ${a.tier ?? 'unknown'}, projectId: ${a.projectId ?? 'none'})`);
}

// ── Step 3: Send to server via SSH + curl (upsert mode) ──────────────────────
console.log('\n[3/3] Sending to server (upsert mode)...');

// We SSH into the server and POST directly to localhost:39281 there.
// The import endpoint handles encryption with the server's own ENCRYPTION_KEY.
// We use --upsert flag → we need the server to support it. We'll use the
// standard import first (for new accounts) then separately update existing ones.

const escapedBundle = bundle.replace(/'/g, "'\\''");
const sshCmd = `../unigate-server/ssh-unigate.sh "curl -s -X POST 'http://localhost:39281/api/accounts/import' -H 'Content-Type: application/json' -d '{\\"bundle\\":\\"${escapedBundle}\\",\\"password\\":\\"${PASSWORD}\\"}'"`;

let importResult;
try {
  const raw = execSync(sshCmd, { maxBuffer: 50 * 1024 * 1024 }).toString().trim();
  importResult = JSON.parse(raw);
  console.log('\n✓ Import result (new accounts only):');
  console.log(`   Imported: ${importResult.imported}`);
  console.log(`   Skipped (existing): ${importResult.skipped}`);
  if (importResult.details?.imported?.length) {
    console.log(`   New accounts added: ${importResult.details.imported.join(', ')}`);
  }
  if (importResult.details?.skipped?.length) {
    console.log(`   Existing (token update needed): ${importResult.details.skipped.join(', ')}`);
  }
} catch (e) {
  console.error('Import step failed:', e.message);
  process.exit(1);
}

// ── Step 4: Update tokens for already-existing accounts ─────────────────────
const skipped = importResult.details?.skipped ?? [];
if (skipped.length === 0) {
  console.log('\n✓ No existing accounts need token updates.');
} else {
  console.log(`\n[4/4] Updating tokens for ${skipped.length} existing account(s)...`);

  for (const email of skipped) {
    const acct = payload.accounts.find(a => a.email === email);
    if (!acct) continue;

    // Call a targeted update endpoint on the server
    // We'll use the switch-account or a direct DB update via Node on the server
    const updateScript = `
const path = require('path');
const appDir = '/home/unigate/apps/multigravity-elysium';
// Load encryption key from server env
const fs = require('fs');
const envFile = appDir + '/.env.local';
if (fs.existsSync(envFile)) {
  const lines = fs.readFileSync(envFile, 'utf8').split('\\n');
  for (const line of lines) {
    const [k, ...v] = line.split('=');
    if (k && v.length) process.env[k.trim()] = v.join('=').trim().replace(/^["']|["']$/g,'');
  }
}

const { PrismaClient } = require(path.join(appDir, 'node_modules/.pnpm/@prisma+client@6.12.0_prisma@6.12.0/node_modules/@prisma/client'));
const crypto = require('crypto');

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
if (!ENCRYPTION_KEY) { console.error('No ENCRYPTION_KEY'); process.exit(1); }

function encrypt(text) {
  const key = Buffer.from(ENCRYPTION_KEY, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

const prisma = new PrismaClient({ datasources: { db: { url: 'file:' + appDir + '/prisma/prod.db' } } });
const email = '${email}';
const refreshToken = ${JSON.stringify(acct.refreshToken)};
const projectId = ${JSON.stringify(acct.projectId)};

prisma.account.updateMany({
  where: { email },
  data: {
    encryptedRefreshToken: encrypt(refreshToken),
    projectId: projectId || undefined,
    isHealthy: true,
    lastError: null,
  }
}).then(r => {
  console.log('Updated ' + r.count + ' record(s) for ' + email);
}).catch(e => {
  console.error('Error:', e.message);
}).finally(() => prisma.$disconnect());
`.replace(/`/g, '\\`');

    try {
      const result = execSync(
        `../unigate-server/ssh-unigate.sh "export PATH=/home/unigate/.nvm/versions/node/v22.22.2/bin:\\$PATH && node -e \\"${updateScript.replace(/"/g, '\\"')}\\""`
      ).toString().trim();
      console.log(`   ✓ ${email}: ${result}`);
    } catch (e) {
      console.error(`   ✗ ${email}: ${e.message}`);
    }
  }
}

console.log('\n✅ Migration complete! Restart multigravity-elysium on the server to pick up changes.');
console.log('   Run: pm2 restart multigravity-elysium');
