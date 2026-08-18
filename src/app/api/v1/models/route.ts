// src/app/api/v1/models/route.ts
// GET /api/v1/models — list all supported models in Anthropic API format.
// Claude Code calls this at startup to discover/validate models before starting.

import { MODEL_POOL_MAP } from '@/lib/cloudcode/client';

const CREATED_AT = new Date('2025-01-01T00:00:00.000Z').toISOString();

const ALL_MODELS = Object.keys(MODEL_POOL_MAP).map((id) => ({
  type: 'model',
  id,
  display_name: id,
  created_at: CREATED_AT,
}));

export async function GET(): Promise<Response> {
  return Response.json({
    data: ALL_MODELS,
    has_more: false,
    first_id: ALL_MODELS[0]?.id ?? null,
    last_id: ALL_MODELS[ALL_MODELS.length - 1]?.id ?? null,
  });
}
