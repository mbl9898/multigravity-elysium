// src/app/api/v1/models/[id]/route.ts
// GET /api/v1/models/:id
// Claude Code CLI hits this to validate a specific model ID before starting.

import { NextRequest } from 'next/server';
import { MODEL_POOL_MAP } from '@/lib/cloudcode/client';

const CREATED_AT = new Date('2025-01-01T00:00:00.000Z').toISOString();

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;

  if (!MODEL_POOL_MAP[id]) {
    return Response.json(
      {
        type: 'error',
        error: { type: 'not_found_error', message: `Model not found: ${id}` },
      },
      { status: 404 },
    );
  }

  return Response.json({
    type: 'model',
    id,
    display_name: id,
    created_at: CREATED_AT,
  });
}
