// src/app/api/v1/messages/route.ts
// POST /api/v1/messages — Anthropic-compatible gateway endpoint.
//
// Accepts the native Anthropic Messages API request shape and returns
// Anthropic-format SSE events or a synchronous JSON message object.
// Internally routes through the same Elysium account router and Google
// CloudCode proxy as the OpenAI-compatible endpoint.
//
// No auth — localhost-only. Security enforced by the AI CLI Gateway.

import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import {
  CLOUDCODE_ENDPOINTS,
  MODEL_POOL_MAP,
  buildRequestHeaders,
  buildClaudePayload,
  buildGeminiPayload,
  parseGoogleSSELine,
  extractTextFromSSE,
  resolvePaseoAlias,
} from '@/lib/cloudcode/client';
import { collapseAnthropicMessages } from '@/lib/cloudcode/collapse';
import {
  selectAndLockAccount,
  releaseAccount,
  markExhausted,
  AccountPoolExhaustedError,
  LockedAccountUnavailableError,
} from '@/lib/router/accountRouter';

// ─── Request schema ───────────────────────────────────────────────────────────

interface AnthropicRequest {
  model: string;
  messages: Array<{
    role: 'user' | 'assistant';
    content: string | Array<{ type: string; text?: string }>;
  }>;
  system?: string;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function errorResponse(message: string, status: number, type = 'api_error'): Response {
  return Response.json({ type: 'error', error: { type, message } }, { status });
}

async function openUpstream(
  model: string,
  pool: 'gemini' | 'anthropic',
  buildPayloadFn: (projectId: string | null) => string,
  maxRetries: number,
): Promise<{ response: globalThis.Response; accountId: string; email: string }> {
  let attempt = 0;
  while (attempt <= maxRetries) {
    const { accountId, email, accessToken, projectId } = await selectAndLockAccount(pool);
    const headers = buildRequestHeaders(accessToken);
    const payloadStr = buildPayloadFn(projectId);
    let endpointFailed = false;

    for (const baseUrl of CLOUDCODE_ENDPOINTS) {
      try {
        const upstream = await fetch(
          `${baseUrl}/v1internal:streamGenerateContent?alt=sse`,
          { method: 'POST', headers, body: payloadStr },
        );

        // Auth/rate-limit errors → mark account exhausted, try next account
        if (upstream.status === 429 || upstream.status === 403) {
          releaseAccount(accountId);
          await markExhausted(accountId, pool);
          endpointFailed = true;
          attempt++;
          break;
        }

        // Server errors (503, 502, 500…) → try the next endpoint first;
        // if all endpoints fail for this account, move on to the next account.
        if (!upstream.ok) {
          console.warn(`[openUpstream] HTTP ${upstream.status} from ${baseUrl}, trying next endpoint…`);
          endpointFailed = true;
          continue;
        }

        return { response: upstream, accountId, email };
      } catch (err) {
        if (err instanceof AccountPoolExhaustedError || err instanceof LockedAccountUnavailableError) {
          throw err;
        }
        // Network error on this endpoint — try the next one
        console.warn(`[openUpstream] Network error on ${baseUrl}:`, err);
        endpointFailed = true;
      }
    }

    // All endpoints failed for this account — release and retry with another
    if (endpointFailed) {
      try { releaseAccount(accountId); } catch { /* already released */ }
      attempt++;
    }
  }
  throw new AccountPoolExhaustedError(pool, 'retry_exhausted');
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<Response> {
  let body: AnthropicRequest;
  try {
    body = (await req.json()) as AnthropicRequest;
  } catch {
    return errorResponse('Invalid JSON body', 400, 'invalid_request_error');
  }

  const { model: rawModel, messages, system, max_tokens = 8192, temperature, stream = false } = body;

  // Resolve Paseo alias (e.g. claude-3-7-sonnet-20250219 → gemini-3.6-flash-high)
  const model = resolvePaseoAlias(rawModel);

  if (!model || !messages?.length) {
    return errorResponse('model and messages are required', 400, 'invalid_request_error');
  }

  const pool = MODEL_POOL_MAP[model];
  if (!pool) {
    return errorResponse(
      `Unknown model: ${model}. Supported: ${Object.keys(MODEL_POOL_MAP).join(', ')}`,
      400,
      'invalid_request_error',
    );
  }

  console.log(`[ELYSIUM PROXY] /v1/messages → model: ${model}, pool: ${pool}`);

  const { messages: collapsed, systemPrompt } = collapseAnthropicMessages(messages, system);

  const buildPayloadFn = (projectId: string | null) =>
    JSON.stringify(
      pool === 'anthropic'
        ? buildClaudePayload(model, collapsed, {
            maxOutputTokens: max_tokens,
            temperature,
            systemPrompt: systemPrompt || undefined,
            projectId,
          })
        : buildGeminiPayload(model, collapsed, { maxOutputTokens: max_tokens, temperature, projectId, systemPrompt: systemPrompt || undefined })
    );

  let maxRetries = 5;
  try {
    const { prisma } = await import('@/lib/database/client');
    const count = await prisma.account.count({ where: { isHealthy: true } });
    maxRetries = Math.max(count, 1);
  } catch { /* use default */ }

  const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

  // ── Non-streaming ──────────────────────────────────────────────────────────
  if (!stream) {
    let accountId = '';
    try {
      const { response, accountId: aid } = await openUpstream(model, pool, buildPayloadFn, maxRetries);
      accountId = aid;
      const rawText = await response.text();
      const text = extractTextFromSSE(rawText);
      releaseAccount(accountId);
      return Response.json({
        id: messageId,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text }],
        model: rawModel,  // echo back the client's original model ID
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    } catch (err) {
      if (accountId) releaseAccount(accountId);
      if (err instanceof AccountPoolExhaustedError || err instanceof LockedAccountUnavailableError) {
        return errorResponse(err.message, 503, 'overloaded_error');
      }
      console.error('[/api/v1/messages] Error:', err);
      return errorResponse(String(err), 502, 'api_error');
    }
  }

  // ── True streaming — Anthropic SSE event format ────────────────────────────
  let accountId = '';
  let upstreamResponse: globalThis.Response | null = null;

  try {
    const { response, accountId: aid } = await openUpstream(model, pool, buildPayloadFn, maxRetries);
    accountId = aid;
    upstreamResponse = response;
  } catch (err) {
    if (err instanceof AccountPoolExhaustedError || err instanceof LockedAccountUnavailableError) {
      return errorResponse(err.message, 503, 'overloaded_error');
    }
    console.error('[/api/v1/messages] Upstream error:', err);
    return errorResponse(String(err), 502, 'api_error');
  }

  const encoder = new TextEncoder();
  const upstreamBody = upstreamResponse.body!;

  const readable = new ReadableStream({
    async start(controller) {
      const reader = upstreamBody.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let outputTokens = 0;
      let contentStarted = false;

      const sse = (event: string, data: unknown) =>
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));

      // Lazily emit content_block_start on first actual text delta so we never
      // open a content block that ends up empty (Claude Code rejects those).
      const emitDelta = (text: string) => {
        if (!contentStarted) {
          contentStarted = true;
          sse('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          });
        }
        outputTokens += Math.ceil(text.length / 4);
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        });
      };

      try {
        // message_start
        sse('message_start', {
          type: 'message_start',
          message: {
            id: messageId,
            type: 'message',
            role: 'assistant',
            content: [],
            model: rawModel,  // echo back the client's original model ID
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });

        // ping
        sse('ping', { type: 'ping' });

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const delta = parseGoogleSSELine(line);
            if (delta === null) continue;
            emitDelta(delta);
          }
        }

        // Flush remaining buffer
        if (buffer) {
          const delta = parseGoogleSSELine(buffer);
          if (delta) emitDelta(delta);
        }

        // If the backend returned zero text (e.g. warmup with max_tokens=1),
        // inject a single space so Claude Code never sees an empty content block.
        if (!contentStarted) {
          emitDelta(' ');
        }

        sse('content_block_stop', { type: 'content_block_stop', index: 0 });

        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: outputTokens },
        });

        sse('message_stop', { type: 'message_stop' });
      } catch (err) {
        sse('error', { type: 'error', error: { type: 'api_error', message: String(err) } });
      } finally {
        reader.releaseLock();
        releaseAccount(accountId);
        controller.close();
      }
    },
    cancel() {
      releaseAccount(accountId);
    },
  });

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
