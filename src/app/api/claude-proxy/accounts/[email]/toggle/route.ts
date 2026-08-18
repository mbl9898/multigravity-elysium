import { NextResponse } from 'next/server';

const PROXY_BASE = 'http://localhost:39288';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ email: string }> },
) {
  const { email } = await params;
  const decodedEmail = decodeURIComponent(email);

  let body: { enabled: boolean };
  try {
    body = await request.json() as { enabled: boolean };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  try {
    const res = await fetch(
      `${PROXY_BASE}/api/accounts/${encodeURIComponent(decodedEmail)}/toggle`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: body.enabled }),
      },
    );
    if (!res.ok) {
      const text = await res.text();
      return NextResponse.json(
        { error: `Proxy returned ${res.status}`, detail: text },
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
