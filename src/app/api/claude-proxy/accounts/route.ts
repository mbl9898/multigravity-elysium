import { NextResponse } from 'next/server';

const PROXY_BASE = 'http://localhost:39288';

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
