// src/lib/cloudcode/client.ts
// Shared CloudCode helpers used by:
//   - /api/chat (legacy in-app chat)
//   - /api/v1/chat/completions (OpenAI-compatible gateway)
//   - /api/v1/messages (Anthropic-compatible gateway)
//
// KEY RULES (from open-source proxy analysis):
//   1. NO x-goog-user-project header
//   2. Wrap payload in { model, request: { ... } }
//   3. Claude uses "role: assistant" (not "model"), system prompt in systemInstruction
//   4. Gemini uses "role: model" for assistant turns

import { randomUUID } from 'crypto';

export const CLOUDCODE_ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
] as const;

export const MODEL_POOL_MAP: Record<string, 'gemini' | 'anthropic'> = {
  // ── Native Elysium model IDs ────────────────────────────────────────────────
  'gemini-2.5-flash-lite':       'gemini',
  'gemini-2.5-flash':            'gemini',
  'gemini-2.5-pro':              'gemini',
  'gemini-3-flash':              'gemini',
  'gemini-3-flash-agent':        'gemini',
  'gemini-3.5-flash':            'gemini',
  'gemini-3.5-flash-medium':     'gemini',
  'gemini-3.5-flash-high':       'gemini',
  'gemini-3.5-flash-low':        'gemini',
  'gemini-3.6-flash-high':       'gemini',
  'gemini-3.6-flash-medium':     'gemini',
  'gemini-3.6-flash-low':        'gemini',
  'gemini-3.1-pro-low':          'gemini',
  'gemini-3.1-pro-high':         'gemini',
  'claude-sonnet-4-6':           'anthropic',
  'claude-sonnet-4-6-thinking':  'anthropic',
  'claude-opus-4-6':             'anthropic',
  'claude-opus-4-6-thinking':    'anthropic',
  'gpt-oss-120b-medium':         'anthropic',
  // ── Paseo alias IDs (date-stamped Anthropic IDs Paseo accepts natively) ─────
  // These are resolved via PASEO_ALIAS_MAP before pool selection, so the pool
  // here reflects the actual backend that will handle the request.
  'claude-3-5-haiku-20241022':   'gemini',   // → gemini-3.5-flash-low
  'claude-3-haiku-20240307':     'gemini',   // → gemini-3.5-flash-medium
  'claude-3-5-sonnet-20241022':  'gemini',   // → gemini-3.5-flash-high
  'claude-3-5-sonnet-latest':    'gemini',   // → gemini-3.5-flash-high
  'claude-3-7-sonnet-20250219':  'gemini',   // → gemini-3.6-flash-high
  'claude-3-7-sonnet-latest':    'gemini',   // → gemini-3.6-flash-high
  'claude-3-opus-20240229':      'gemini',   // → gemini-3.1-pro-high
  'claude-3-opus-latest':        'gemini',   // → gemini-3.1-pro-high
};

/**
 * Maps Paseo-facing model IDs (standard date-stamped Anthropic IDs that Paseo
 * accepts without validation errors) to actual Elysium internal model IDs.
 * Apply this BEFORE pool selection and payload building.
 */
export const PASEO_ALIAS_MAP: Record<string, string> = {
  // ── Claude 3.x (still used by older Claude Code / Paseo) ─────────────────────
  'claude-3-5-haiku-20241022':  'gemini-3.5-flash-low',
  'claude-3-haiku-20240307':    'gemini-3.5-flash-medium',
  'claude-3-5-sonnet-20241022': 'gemini-3.5-flash-high',
  'claude-3-5-sonnet-latest':   'gemini-3.5-flash-high',
  'claude-3-7-sonnet-20250219': 'gemini-3.6-flash-high',
  'claude-3-7-sonnet-latest':   'gemini-3.6-flash-high',
  'claude-3-opus-20240229':     'gemini-3.1-pro-high',
  'claude-3-opus-latest':       'gemini-3.1-pro-high',
  // ── Claude 4.x (Claude Code 2.1.x default models) ────────────────────────────
  'claude-sonnet-4-5':          'gemini-3.5-flash-high',
  'claude-sonnet-4-5-20250514': 'gemini-3.5-flash-high',
  'claude-sonnet-4-5-20250904': 'gemini-3.5-flash-high',
  'claude-haiku-4-5':           'gemini-3.5-flash-low',
  'claude-haiku-4-5-20250514':  'gemini-3.5-flash-low',
  'claude-opus-4-5':            'gemini-3.1-pro-high',
  'claude-opus-4-5-20250514':   'gemini-3.1-pro-high',
  'claude-sonnet-4-6':          'gemini-3.6-flash-high',
  'claude-sonnet-4-6-20251030': 'gemini-3.6-flash-high',
  'claude-opus-4-6':            'gemini-3.1-pro-high',
  'claude-opus-4-6-20251030':   'gemini-3.1-pro-high',
};

/** Resolve a Paseo alias to its actual Elysium model ID.
 * Falls back to gemini-3.5-flash-high for any unrecognised claude-* ID
 * so Claude Code never gets a 400 Unknown Model error.
 */
export function resolvePaseoAlias(model: string): string {
  if (PASEO_ALIAS_MAP[model]) return PASEO_ALIAS_MAP[model];
  // Catch-all: any claude-* we haven't explicitly mapped → route to best Gemini pool
  if (model.startsWith('claude-')) return 'gemini-3.5-flash-high';
  return model;
}

export interface CloudCodeMessage {
  role: 'user' | 'assistant' | 'model';
  content: string;
  images?: Array<{ mimeType: string; data: string }>;
}

/** Normalize frontend UI model IDs to Google CloudCode supported backend model IDs. */
export function normalizeModelId(id: string): string {
  if (id.includes('pro')) return 'gemini-2.5-pro';
  if (id.includes('sonnet') || id.includes('opus')) return 'claude-sonnet-4-6';
  if (id.includes('gpt')) return 'gpt-oss-120b-medium';
  if (id.includes('flash') || id.includes('gemini')) return 'gemini-2.5-flash-lite';
  return id;
}

/** Standard request headers for cloudcode-pa.googleapis.com. No x-goog-user-project. */
export function buildRequestHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': 'antigravity/1.11.3 windows/amd64',
    requestId: randomUUID(),
    requestType: 'agent',
    'X-Goog-Api-Client': 'google-cloud-sdk vscode_cloudshelleditor/0.1',
    'Client-Metadata': JSON.stringify({
      ideType: 'ANTIGRAVITY',
      platform: process.platform === 'win32' ? 'WINDOWS' : 'MACOS',
      pluginType: 'GEMINI',
    }),
  };
}

/** Build the CloudCode SSE request payload for Gemini models. */
export function buildGeminiPayload(
  modelId: string,
  messages: CloudCodeMessage[],
  options?: { maxOutputTokens?: number; temperature?: number; projectId?: string | null; systemPrompt?: string }
): object {
  const targetModel = normalizeModelId(modelId);
  return {
    model: targetModel,
    ...(options?.projectId ? { project: options.projectId } : {}),
    request: {
      model: targetModel,
      // Inject system prompt via Gemini's systemInstruction so it is always
      // respected regardless of message history length.
      ...(options?.systemPrompt
        ? { systemInstruction: { parts: [{ text: options.systemPrompt }] } }
        : {}),
      contents: messages.map((m) => {
        const parts: Array<Record<string, unknown>> = [];
        // Images FIRST — model sees visual context before reading the text instruction
        if (m.images) {
          for (const img of m.images) {
            parts.push({
              inlineData: {
                mimeType: img.mimeType,
                data: img.data,
              },
            });
          }
        }
        parts.push({ text: m.content });
        return {
          role: m.role === 'assistant' ? 'model' : m.role,
          parts,
        };
      }),
      generationConfig: {
        maxOutputTokens: options?.maxOutputTokens ?? 8192,
        temperature: options?.temperature ?? 1.0,
      },
    },
  };
}

/** Build the CloudCode SSE request payload for Claude/Anthropic models. */
export function buildClaudePayload(
  modelId: string,
  messages: CloudCodeMessage[],
  options?: { maxOutputTokens?: number; temperature?: number; systemPrompt?: string; projectId?: string | null }
): object {
  const targetModel = normalizeModelId(modelId);
  const payload: Record<string, unknown> = {
    model: targetModel,
    ...(options?.projectId ? { project: options.projectId } : {}),
    request: {
      model: targetModel,
      contents: messages.map((m) => {
        const parts: Array<Record<string, unknown>> = [];
        // Images FIRST — model sees visual context before reading the text instruction
        if (m.images) {
          for (const img of m.images) {
            parts.push({
              inlineData: {
                mimeType: img.mimeType,
                data: img.data,
              },
            });
          }
        }
        parts.push({ text: m.content });
        return {
          role: m.role === 'assistant' ? 'model' : m.role,
          parts,
        };
      }),
      generationConfig: {
        maxOutputTokens: options?.maxOutputTokens ?? 8192,
        temperature: options?.temperature ?? 1.0,
      },
    },
  };

  if (options?.systemPrompt) {
    (payload.request as Record<string, unknown>).systemInstruction = {
      parts: [{ text: options.systemPrompt }],
    };
  }

  return payload;
}

/**
 * Parse a single SSE line from Google's streamGenerateContent endpoint.
 *
 * Google SSE line format:
 *   data: {"response":{"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}}
 *
 * Returns the extracted text delta, or null for non-content lines
 * (keepalives, [DONE], metadata-only chunks, etc.)
 */
export function parseGoogleSSELine(line: string): string | null {
  if (!line.startsWith('data: ')) return null;
  const payload = line.slice(6).trim();
  if (!payload || payload === '[DONE]') return null;
  try {
    const chunk = JSON.parse(payload) as {
      response?: {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
          finishReason?: string;
        }>;
      };
    };
    const text = chunk?.response?.candidates?.[0]?.content?.parts?.[0]?.text;
    return typeof text === 'string' && text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

/**
 * Buffer and parse a full SSE response body into a single text string.
 * Used for non-streaming (stream:false) calls.
 */
export function extractTextFromSSE(rawText: string): string {
  let fullText = '';
  for (const line of rawText.split('\n')) {
    const delta = parseGoogleSSELine(line);
    if (delta) fullText += delta;
  }
  return fullText;
}
