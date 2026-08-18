// src/app/api/v1/responses/route.ts
// POST /api/v1/responses — OpenAI Responses API endpoint.
//
// Codex uses the Responses API (not chat/completions) as its LLM transport.
// This route translates between the Responses API wire format and our existing
// Elysium account-pooling backend, then streams back proper Responses API SSE events.
//
// References:
//   https://platform.openai.com/docs/api-reference/responses
//   https://platform.openai.com/docs/api-reference/realtime-server-events

import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import {
  MODEL_POOL_MAP,
  CLOUDCODE_ENDPOINTS,
  buildRequestHeaders,
  buildGeminiPayload,
  buildClaudePayload,
  parseGoogleSSELine,
  extractTextFromSSE,
  resolvePaseoAlias,
} from '@/lib/cloudcode/client';
import { collapseOpenAIMessages, type OpenAIMessage } from '@/lib/cloudcode/collapse';
import {
  selectAndLockAccount,
  releaseAccount,
  markExhausted,
  AccountPoolExhaustedError,
  LockedAccountUnavailableError,
} from '@/lib/router/accountRouter';

// ─── Responses API input types ────────────────────────────────────────────────

type ResponsesInputItem =
  | { type: 'message'; role: 'user' | 'assistant'; content: string | Array<{ type: string; text?: string }> }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string };

interface ResponsesRequest {
  model: string;
  /** Single string OR array of input items (messages + tool results). */
  input: string | ResponsesInputItem[];
  /** Optional system prompt equivalent. */
  instructions?: string;
  stream?: boolean;
  max_output_tokens?: number;
  temperature?: number;
  tools?: unknown[];
  tool_choice?: unknown;
  previous_response_id?: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function errorResponse(message: string, status: number, code = 'api_error'): Response {
  return Response.json({ error: { message, type: 'api_error', code } }, { status });
}

/**
 * Convert Responses API `input` into standard OpenAI chat messages so we can
 * feed them into the same Gemini/Claude payload builders we use everywhere else.
 */
function inputToMessages(
  input: string | ResponsesInputItem[],
  instructions?: string,
): OpenAIMessage[] {
  const msgs: OpenAIMessage[] = [];

  if (instructions) {
    msgs.push({ role: 'system', content: instructions });
  }

  if (typeof input === 'string') {
    msgs.push({ role: 'user', content: input });
    return msgs;
  }

  for (const item of input) {
    if (item.type === 'message') {
      const text =
        typeof item.content === 'string'
          ? item.content
          : item.content.map((p) => p.text ?? '').join('');
      msgs.push({ role: item.role, content: text });
    } else if (item.type === 'function_call') {
      // Represent as assistant message so LLM understands what happened
      msgs.push({
        role: 'assistant',
        content: `[Tool call: ${item.name}(${item.arguments})]`,
      });
    } else if (item.type === 'function_call_output') {
      // Represent as tool result
      msgs.push({ role: 'user', content: `[Tool result: ${item.output}]` });
    }
  }

  return msgs;
}

/** Try to get a successful upstream response, retrying across the account pool. */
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

    for (const baseUrl of CLOUDCODE_ENDPOINTS) {
      try {
        const upstream = await fetch(
          `${baseUrl}/v1internal:streamGenerateContent?alt=sse`,
          { method: 'POST', headers, body: payloadStr },
        );

        if (upstream.status === 429 || upstream.status === 403) {
          releaseAccount(accountId);
          await markExhausted(accountId, pool);
          attempt++;
          break;
        }

        if (!upstream.ok) {
          releaseAccount(accountId);
          throw new Error(`HTTP ${upstream.status} from ${baseUrl}`);
        }

        return { response: upstream, accountId, email };
      } catch (err) {
        console.error(`[responses/openUpstream] error:`, err);
        if (err instanceof AccountPoolExhaustedError || err instanceof LockedAccountUnavailableError) {
          throw err;
        }
        const isLast = CLOUDCODE_ENDPOINTS.indexOf(baseUrl as typeof CLOUDCODE_ENDPOINTS[number]) === CLOUDCODE_ENDPOINTS.length - 1;
        if (isLast) {
          releaseAccount(accountId);
          throw err;
        }
      }
    }
  }
  throw new AccountPoolExhaustedError(pool, 'retry_exhausted');
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<Response> {
  let body: ResponsesRequest;
  try {
    body = (await req.json()) as ResponsesRequest;
  } catch {
    return errorResponse('Invalid JSON body', 400, 'invalid_request');
  }

  const rawModel = body.model;
  if (!rawModel || !body.input) {
    return errorResponse('model and input are required', 400, 'invalid_request');
  }

  // Resolve alias (claude-* → gemini-*, etc.)
  const model = resolvePaseoAlias(rawModel);
  const pool = MODEL_POOL_MAP[model];
  if (!pool) {
    return errorResponse(
      `Unknown model: ${rawModel} (resolved: ${model}). Supported: ${Object.keys(MODEL_POOL_MAP).join(', ')}`,
      400,
      'invalid_model',
    );
  }

  console.log(`[ELYSIUM PROXY] /v1/responses → model: ${rawModel}→${model}, pool: ${pool}`);

  // Convert Responses API input to standard chat messages
  const messages = inputToMessages(body.input, body.instructions);
  const collapsed = collapseOpenAIMessages(messages);

  const buildPayloadFn = (projectId: string | null) =>
    JSON.stringify(
      pool === 'anthropic'
        ? buildClaudePayload(model, collapsed, { maxOutputTokens: body.max_output_tokens, temperature: body.temperature, projectId })
        : buildGeminiPayload(model, collapsed, { maxOutputTokens: body.max_output_tokens, temperature: body.temperature, projectId }),
    );

  let maxRetries = 5;
  try {
    const { prisma } = await import('@/lib/database/client');
    const count = await prisma.account.count({ where: { isHealthy: true } });
    maxRetries = Math.max(count, 1);
  } catch { /* use default */ }

  // ── Non-streaming ────────────────────────────────────────────────────────────
  if (!body.stream) {
    let accountId = '';
    try {
      const { response, accountId: aid } = await openUpstream(model, pool, buildPayloadFn, maxRetries);
      accountId = aid;
      const rawText = await response.text();
      const text = extractTextFromSSE(rawText);
      releaseAccount(accountId);

      const respId = `resp_${randomUUID().replace(/-/g, '')}`;
      const itemId = `msg_${randomUUID().replace(/-/g, '')}`;
      return Response.json({
        id: respId,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model: rawModel,
        output: [{
          id: itemId,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text }],
        }],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      });
    } catch (err) {
      if (accountId) releaseAccount(accountId);
      if (err instanceof AccountPoolExhaustedError || err instanceof LockedAccountUnavailableError) {
        return errorResponse(err.message, 503, 'pool_exhausted');
      }
      console.error('[/api/v1/responses] Error:', err);
      return errorResponse(String(err), 502, 'upstream_error');
    }
  }

  // ── Streaming — Responses API SSE format ─────────────────────────────────────
  let accountId = '';
  let upstreamResponse: globalThis.Response | null = null;

  try {
    const { response, accountId: aid } = await openUpstream(model, pool, buildPayloadFn, maxRetries);
    accountId = aid;
    upstreamResponse = response;
  } catch (err) {
    if (err instanceof AccountPoolExhaustedError || err instanceof LockedAccountUnavailableError) {
      return errorResponse(err.message, 503, 'pool_exhausted');
    }
    console.error('[/api/v1/responses] Upstream error:', err);
    return errorResponse(String(err), 502, 'upstream_error');
  }

  const respId   = `resp_${randomUUID().replace(/-/g, '')}`;
  const itemId   = `msg_${randomUUID().replace(/-/g, '')}`;
  const encoder  = new TextEncoder();
  const upBody   = upstreamResponse.body!;
  let   seq      = 0;
  let   fullText = '';

  const readable = new ReadableStream({
    async start(controller) {
      const reader  = upBody.getReader();
      const decoder = new TextDecoder();
      let   buffer  = '';

      const emit = (eventName: string, data: unknown) => {
        const line = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
        controller.enqueue(encoder.encode(line));
      };

      // ── Opening events ──────────────────────────────────────────────────────
      emit('response.created', {
        type: 'response.created',
        sequence_number: seq++,
        response: { id: respId, object: 'realtime.response', status: 'in_progress', model: rawModel, output: [] },
      });
      emit('response.output_item.added', {
        type: 'response.output_item.added',
        sequence_number: seq++,
        output_index: 0,
        item: { id: itemId, object: 'realtime.item', type: 'message', role: 'assistant', content: [], status: 'in_progress' },
      });
      emit('response.content_part.added', {
        type: 'response.content_part.added',
        sequence_number: seq++,
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '' },
      });

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const delta = parseGoogleSSELine(line);
            if (!delta) continue;
            fullText += delta;
            emit('response.output_text.delta', {
              type: 'response.output_text.delta',
              sequence_number: seq++,
              item_id: itemId,
              output_index: 0,
              content_index: 0,
              delta,
            });
          }
        }

        // Flush remaining buffer
        if (buffer) {
          const delta = parseGoogleSSELine(buffer);
          if (delta) {
            fullText += delta;
            emit('response.output_text.delta', {
              type: 'response.output_text.delta',
              sequence_number: seq++,
              item_id: itemId,
              output_index: 0,
              content_index: 0,
              delta,
            });
          }
        }

        // ── Closing events ────────────────────────────────────────────────────
        emit('response.output_text.done', {
          type: 'response.output_text.done',
          sequence_number: seq++,
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          text: fullText,
        });
        emit('response.output_item.done', {
          type: 'response.output_item.done',
          sequence_number: seq++,
          output_index: 0,
          item: {
            id: itemId,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: fullText }],
          },
        });
        emit('response.completed', {
          type: 'response.completed',
          sequence_number: seq++,
          response: {
            id: respId,
            status: 'completed',
            model: rawModel,
            output: [{
              id: itemId,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: fullText }],
            }],
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          },
        });
      } catch (err) {
        emit('error', { type: 'error', code: 'upstream_error', message: String(err) });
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
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
