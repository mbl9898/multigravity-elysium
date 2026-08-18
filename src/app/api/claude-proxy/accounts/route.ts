import { NextResponse } from 'next/server';
import { prisma } from '@/lib/database/client';
import { decrypt } from '@/lib/encryption';
import fs from 'fs';
import path from 'path';
import os from 'os';

const PROXY_BASE = 'http://localhost:39288';
const ACCOUNTS_JSON_PATH = path.join(os.homedir(), '.config/antigravity-proxy/accounts.json');

export async function GET() {
  try {
    const res = await fetch(`${PROXY_BASE}/api/accounts`, {
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) {
      return NextResponse.json(
        { error: `Proxy returned ${res.status}` },
        { status: res.status },
      );
    }
    const data = await res.json();
    return NextResponse.json(data);
  } catch (err) {
    return NextResponse.json(
      { error: 'Failed to reach antigravity-claude-proxy', detail: String(err) },
      { status: 502 },
    );
  }
}

interface ProxyAccount {
  email: string;
  source: string;
  enabled: boolean;
  refreshToken?: string;
  apiKey?: string;
  projectId?: string;
  addedAt?: string;
  isInvalid?: boolean;
  invalidReason?: string | null;
  verifyUrl?: string | null;
  modelRateLimits?: Record<string, unknown>;
  lastUsed?: string | null;
  subscription?: {
    tier: string;
    projectId: string | null;
    detectedAt: string;
  };
  quota?: {
    models: Record<string, unknown>;
    lastChecked: string | null;
  };
}

export async function POST(request: Request) {
  let body: { email: string };
  try {
    body = await request.json() as { email: string };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { email } = body;
  if (!email) {
    return NextResponse.json({ error: 'Email is required' }, { status: 400 });
  }

  try {
    const account = await prisma.account.findFirst({
      where: { email },
    });

    if (!account) {
      return NextResponse.json(
        { error: 'Account not found in dashboard database' },
        { status: 404 },
      );
    }

    let refreshToken: string;
    try {
      refreshToken = decrypt(account.encryptedRefreshToken);
    } catch (decryptErr) {
      console.error(`[POST /api/claude-proxy/accounts] Decryption failed for ${email}:`, decryptErr);
      return NextResponse.json(
        { error: 'Failed to decrypt account refresh token' },
        { status: 500 },
      );
    }

    // Direct write to proxy's accounts.json file to bypass static MAX_ACCOUNTS limits
    // and avoid requiring a proxy server restart.
    let accountsData = { accounts: [] as ProxyAccount[], settings: {}, activeIndex: 0 };
    try {
      if (fs.existsSync(ACCOUNTS_JSON_PATH)) {
        const fileContent = fs.readFileSync(ACCOUNTS_JSON_PATH, 'utf8');
        accountsData = JSON.parse(fileContent);
      }
    } catch (readErr) {
      console.error('[POST /api/claude-proxy/accounts] Error reading accounts.json, starting fresh:', readErr);
    }

    if (!Array.isArray(accountsData.accounts)) {
      accountsData.accounts = [];
    }

    const existingIndex = accountsData.accounts.findIndex((a) => a.email === email);
    const accountPayload: ProxyAccount = {
      email: account.email,
      source: 'oauth',
      enabled: true,
      refreshToken: refreshToken,
      projectId: account.projectId || undefined,
      addedAt: new Date().toISOString(),
      isInvalid: false,
      invalidReason: null,
      verifyUrl: null,
      modelRateLimits: {},
      lastUsed: null,
      subscription: {
        tier: account.tier || 'unknown',
        projectId: account.projectId || null,
        detectedAt: new Date().toISOString()
      },
      quota: { models: {}, lastChecked: null },
    };

    if (existingIndex !== -1) {
      accountsData.accounts[existingIndex] = {
        ...accountsData.accounts[existingIndex],
        ...accountPayload,
        addedAt: accountsData.accounts[existingIndex].addedAt || accountPayload.addedAt,
      };
    } else {
      accountsData.accounts.push(accountPayload);
    }

    // Write back atomically via tmp file
    const tmpPath = ACCOUNTS_JSON_PATH + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(accountsData, null, 2), 'utf8');
    fs.renameSync(tmpPath, ACCOUNTS_JSON_PATH);

    // Call /api/accounts/reload on the proxy to reload memory state without restarting the process
    try {
      const reloadRes = await fetch(`${PROXY_BASE}/api/accounts/reload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!reloadRes.ok) {
        console.warn(`[POST /api/claude-proxy/accounts] Proxy reload returned status ${reloadRes.status}`);
      }
    } catch (reloadErr) {
      console.warn('[POST /api/claude-proxy/accounts] Failed to trigger proxy memory reload, but accounts.json was successfully updated:', reloadErr);
    }

    return NextResponse.json({
      success: true,
      data: {
        status: 'ok',
        results: {
          added: existingIndex === -1 ? [email] : [],
          updated: existingIndex !== -1 ? [email] : [],
          failed: [],
        },
        message: `Successfully synced ${email}`,
      },
    });
  } catch (err) {
    console.error(`[POST /api/claude-proxy/accounts] Error syncing ${email}:`, err);
    return NextResponse.json(
      { error: 'Failed to sync with antigravity-claude-proxy', detail: String(err) },
      { status: 502 },
    );
  }
}
