import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  LLMConfigStore,
  discoverLocalServices,
  testProviderConnection,
} from './llm-config.mjs';
import { PrivacyMaskingRuntime } from './llm-masking.mjs';
import { createBudgetTracker } from './llm-budget.mjs';
import { createLogger } from './llm-log.mjs';

const MAX_USAGE_ENTRIES = 200;
const log = createLogger();

// Accept a caller's X-Request-Id only if it is short and safe to echo into logs.
function pickRequestId(raw) {
  const value = String(raw || '');
  return /^[A-Za-z0-9._-]{1,64}$/.test(value) ? value : crypto.randomUUID();
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Blocks DNS rebinding: a hostile domain re-pointed at 127.0.0.1 still sends
// its own name in the Host header.
export function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  let host = raw;
  if (host.startsWith('[')) {
    host = host.slice(1, host.indexOf(']'));
  } else if (host.split(':').length === 2) {
    host = host.split(':')[0];
  }
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isLoopbackOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (
      u.hostname === 'localhost' ||
      u.hostname === '127.0.0.1' ||
      u.hostname === '::1' ||
      u.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

function writeJson(res, status, data, origin = '', extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (origin && isLoopbackOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers.Vary = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 20 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

// Per-session secret: first 32 hex of HMAC-SHA256(uiToken, "canvas-llm-gateway:" + session).
// Must match SessionGatewayKey in backend/session.go.
export function sessionGatewaySecret(uiToken, sessionId) {
  return crypto
    .createHmac('sha256', uiToken)
    .update(`canvas-llm-gateway:${sessionId}`)
    .digest('hex')
    .slice(0, 32);
}

export function extractGatewayAuth(req, urlObj, expectedToken) {
  const headerSessionToken = String(req.headers['x-session-token'] || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const xApiKey = String(req.headers['x-api-key'] || '').trim();
  const xGoogKey = String(req.headers['x-goog-api-key'] || '').trim();
  const queryKey = String(urlObj.searchParams.get('key') || '').trim();

  let rawKey = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    rawKey = authHeader.slice(7).trim();
  } else if (xApiKey) {
    rawKey = xApiKey;
  } else if (xGoogKey) {
    rawKey = xGoogKey;
  } else if (queryKey) {
    rawKey = queryKey;
  } else if (headerSessionToken) {
    rawKey = headerSessionToken;
  }

  let sessionId = String(req.headers['x-canvas-session-id'] || '').trim();
  if (rawKey.startsWith('cv-')) {
    const rest = rawKey.slice(3);
    const dotIdx = rest.lastIndexOf('.');
    const parsedSession = dotIdx > 0 ? rest.slice(0, dotIdx) : rest;
    const providedSecret = dotIdx > 0 ? rest.slice(dotIdx + 1) : '';
    if (!sessionId && parsedSession) sessionId = parsedSession;

    if (!expectedToken) {
      return { ok: false, sessionId: sessionId || '' };
    }
    if (timingSafeEqualStr(headerSessionToken, expectedToken)) {
      return { ok: true, sessionId: sessionId || 'local' };
    }
    if (providedSecret && timingSafeEqualStr(providedSecret, sessionGatewaySecret(expectedToken, parsedSession))) {
      return { ok: true, sessionId: sessionId || 'local' };
    }
    return { ok: false, sessionId: sessionId || '' };
  }

  // No configured token means no client can authenticate (fail closed).
  if (!expectedToken) {
    return { ok: false, sessionId: sessionId || '' };
  }
  if (rawKey && timingSafeEqualStr(rawKey, expectedToken)) {
    return { ok: true, sessionId: sessionId || 'gateway' };
  }
  if (headerSessionToken && timingSafeEqualStr(headerSessionToken, expectedToken)) {
    return { ok: true, sessionId: sessionId || 'gateway' };
  }
  return { ok: false, sessionId: '' };
}

// Cached-prompt token counts from any provider usage shape (Anthropic, OpenAI chat/responses, Gemini).
export function extractCacheTokens(usage, usageMetadata) {
  const u = usage || {};
  const read = Number(
    u.cache_read_input_tokens ??
      u.prompt_tokens_details?.cached_tokens ??
      u.input_tokens_details?.cached_tokens ??
      usageMetadata?.cachedContentTokenCount ??
      0
  );
  const creation = Number(u.cache_creation_input_tokens ?? 0);
  return {
    cacheReadTokens: Number.isFinite(read) ? read : 0,
    cacheCreationTokens: Number.isFinite(creation) ? creation : 0,
  };
}

function getProviderProtocol(provider) {
  if (provider.type === 'anthropic') return 'anthropic';
  if (provider.type === 'gemini') return 'gemini';
  return 'openai-chat';
}

function extractTextFromAnthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function cacheControlOf(src) {
  const cc = src?.cache_control;
  return cc && typeof cc === 'object' && !Array.isArray(cc) ? cc : null;
}

// Anthropic prompt caching: keep cache_control markers when the target is Anthropic.
function withCacheControl(block, ...sources) {
  for (const src of sources) {
    const cc = cacheControlOf(src);
    if (cc) {
      block.cache_control = { ...cc };
      break;
    }
  }
  return block;
}

export function openaiRequestToAnthropic(body, targetModel) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const systemParts = [];
  const systemBlocks = [];
  let systemHasCache = false;
  const anthropicMessages = [];

  for (const msg of messages) {
    if (!msg || !msg.role) continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const txt =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n')
            : '';
      if (txt) systemParts.push(txt);
      const msgBlocks = [];
      if (typeof msg.content === 'string') {
        if (msg.content) msgBlocks.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          const text = typeof p === 'string' ? p : p?.text || '';
          if (text) msgBlocks.push(withCacheControl({ type: 'text', text }, p));
        }
      }
      if (msgBlocks.length > 0 && cacheControlOf(msg)) {
        withCacheControl(msgBlocks[msgBlocks.length - 1], msg);
      }
      if (msgBlocks.some((b) => b.cache_control)) systemHasCache = true;
      systemBlocks.push(...msgBlocks);
      continue;
    }

    if (msg.role === 'tool') {
      const toolResultBlock = {
        type: 'tool_result',
        tool_use_id: msg.tool_call_id || msg.name || 'tool_0',
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
      };
      withCacheControl(toolResultBlock, msg);
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(toolResultBlock);
      } else {
        anthropicMessages.push({ role: 'user', content: [toolResultBlock] });
      }
      continue;
    }

    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const blocks = [];
      if (typeof msg.content === 'string' && msg.content) {
        blocks.push({ type: 'text', text: msg.content });
      }
      for (const tc of msg.tool_calls) {
        let inputObj = {};
        try {
          inputObj =
            typeof tc?.function?.arguments === 'string'
              ? JSON.parse(tc.function.arguments || '{}')
              : tc?.function?.arguments || {};
        } catch {
          inputObj = { raw: String(tc?.function?.arguments || '') };
        }
        blocks.push({
          type: 'tool_use',
          id: tc.id || `toolu_${crypto.randomBytes(4).toString('hex')}`,
          name: tc?.function?.name || 'tool',
          input: inputObj,
        });
      }
      if (blocks.length > 0) withCacheControl(blocks[blocks.length - 1], msg);
      anthropicMessages.push({ role: 'assistant', content: blocks });
      continue;
    }

    let content =
      typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((part) => {
              if (part?.type === 'text') return withCacheControl({ type: 'text', text: part.text || '' }, part);
              return { type: 'text', text: JSON.stringify(part) };
            })
          : String(msg.content ?? '');
    if (cacheControlOf(msg)) {
      if (typeof content === 'string' && content) {
        content = [withCacheControl({ type: 'text', text: content }, msg)];
      } else if (Array.isArray(content) && content.length > 0 && !content.some((b) => b.cache_control)) {
        withCacheControl(content[content.length - 1], msg);
      }
    }

    anthropicMessages.push({
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content,
    });
  }

  const out = {
    model: targetModel || body.model,
    max_tokens: Number(body.max_tokens || body.max_completion_tokens || 4096),
    messages: anthropicMessages,
  };
  if (systemHasCache) out.system = systemBlocks;
  else if (systemParts.length > 0) out.system = systemParts.join('\n\n');
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (body.stop) {
    out.stop_sequences = Array.isArray(body.stop) ? body.stop : [String(body.stop)];
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.map((t) =>
      withCacheControl(
        {
          name: t?.function?.name || t?.name || 'tool',
          description: t?.function?.description || t?.description || '',
          input_schema: t?.function?.parameters || t?.input_schema || { type: 'object', properties: {} },
        },
        t,
        t?.function
      )
    );
  }
  if (body.stream) out.stream = true;
  return out;
}

export function anthropicResponseToOpenai(anthJson, requestedModel) {
  const blocks = Array.isArray(anthJson?.content) ? anthJson.content : [];
  const textParts = [];
  const toolCalls = [];

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b?.type === 'text') {
      textParts.push(b.text || '');
    } else if (b?.type === 'tool_use') {
      toolCalls.push({
        id: b.id || `call_${i}`,
        type: 'function',
        function: {
          name: b.name || 'tool',
          arguments: JSON.stringify(b.input ?? {}),
        },
      });
    }
  }

  let finishReason = 'stop';
  if (anthJson?.stop_reason === 'tool_use' || toolCalls.length > 0) finishReason = 'tool_calls';
  else if (anthJson?.stop_reason === 'max_tokens') finishReason = 'length';

  const inputTokens = Number(anthJson?.usage?.input_tokens || 0);
  const outputTokens = Number(anthJson?.usage?.output_tokens || 0);
  const cacheTokens = extractCacheTokens(anthJson?.usage);

  const message = {
    role: 'assistant',
    content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: anthJson?.id || `chatcmpl-${crypto.randomBytes(6).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel || anthJson?.model || 'claude',
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      ...(cacheTokens.cacheReadTokens > 0
        ? { prompt_tokens_details: { cached_tokens: cacheTokens.cacheReadTokens } }
        : {}),
    },
  };
}

export function anthropicRequestToOpenai(body, targetModel) {
  const openaiMessages = [];
  if (body?.system) {
    const sysText =
      typeof body.system === 'string'
        ? body.system
        : extractTextFromAnthropicContent(body.system);
    if (sysText) {
      openaiMessages.push({ role: 'system', content: sysText });
    }
  }

  for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
    if (!msg || !msg.role) continue;
    if (typeof msg.content === 'string') {
      openaiMessages.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) {
      openaiMessages.push({ role: msg.role, content: String(msg.content ?? '') });
      continue;
    }

    if (msg.role === 'user') {
      const textParts = [];
      for (const block of msg.content) {
        if (block?.type === 'tool_result') {
          openaiMessages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id || 'tool_0',
            content:
              typeof block.content === 'string'
                ? block.content
                : extractTextFromAnthropicContent(block.content) || JSON.stringify(block.content ?? ''),
          });
        } else if (block?.type === 'text') {
          textParts.push(block.text || '');
        }
      }
      if (textParts.length > 0) {
        openaiMessages.push({ role: 'user', content: textParts.join('\n') });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      const textParts = [];
      const toolCalls = [];
      for (const block of msg.content) {
        if (block?.type === 'text') textParts.push(block.text || '');
        else if (block?.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `call_${toolCalls.length}`,
            type: 'function',
            function: {
              name: block.name || 'tool',
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const outMsg = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
      };
      if (toolCalls.length > 0) outMsg.tool_calls = toolCalls;
      openaiMessages.push(outMsg);
    }
  }

  const out = {
    model: targetModel || body.model,
    messages: openaiMessages,
  };
  if (typeof body.max_tokens === 'number') out.max_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    out.stop = body.stop_sequences;
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  }
  if (body.stream) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }
  return out;
}

export function openaiResponseToAnthropic(oaiJson, requestedModel) {
  const choice = oaiJson?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (typeof msg.content === 'string' && msg.content.length > 0) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let inputObj = {};
      try {
        inputObj =
          typeof tc?.function?.arguments === 'string'
            ? JSON.parse(tc.function.arguments || '{}')
            : tc?.function?.arguments || {};
      } catch {
        inputObj = {};
      }
      content.push({
        type: 'tool_use',
        id: tc.id || `toolu_${crypto.randomBytes(4).toString('hex')}`,
        name: tc?.function?.name || 'tool',
        input: inputObj,
      });
    }
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: '' });
  }

  let stopReason = 'end_turn';
  if (choice.finish_reason === 'tool_calls') stopReason = 'tool_use';
  else if (choice.finish_reason === 'length') stopReason = 'max_tokens';

  return {
    id: oaiJson?.id || `msg_${crypto.randomBytes(6).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel || oaiJson?.model || 'gpt',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: Number(oaiJson?.usage?.prompt_tokens || 0),
      output_tokens: Number(oaiJson?.usage?.completion_tokens || 0),
    },
  };
}

function responsesRequestToOpenaiChat(body, targetModel) {
  const messages = [];
  if (body.instructions) {
    messages.push({ role: 'system', content: String(body.instructions) });
  }
  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: item });
      } else if (item && item.role) {
        const text =
          typeof item.content === 'string'
            ? item.content
            : Array.isArray(item.content)
              ? item.content.map((c) => c?.text || '').join('\n')
              : '';
        messages.push({ role: item.role, content: text });
      }
    }
  }
  return {
    model: targetModel || body.model,
    messages,
    stream: Boolean(body.stream),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof body.max_output_tokens === 'number' ? { max_tokens: body.max_output_tokens } : {}),
  };
}

function openaiChatToResponsesJson(chatJson, requestedModel) {
  const msgText = chatJson?.choices?.[0]?.message?.content || '';
  return {
    id: `resp_${crypto.randomBytes(6).toString('hex')}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model: requestedModel || chatJson?.model,
    output_text: msgText,
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: msgText }],
      },
    ],
    usage: {
      input_tokens: Number(chatJson?.usage?.prompt_tokens || 0),
      output_tokens: Number(chatJson?.usage?.completion_tokens || 0),
      total_tokens: Number(chatJson?.usage?.total_tokens || 0),
    },
  };
}

function openaiRequestToGemini(body) {
  const systemParts = [];
  const contents = [];
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    const text =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => p?.text || '').join('\n')
          : String(m.content ?? '');
    if (m.role === 'system' || m.role === 'developer') {
      if (text) systemParts.push(text);
    } else {
      contents.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text }],
      });
    }
  }
  const out = { contents };
  if (systemParts.length > 0) {
    out.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
  }
  const generationConfig = {};
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature;
  if (typeof body.max_tokens === 'number') generationConfig.maxOutputTokens = body.max_tokens;
  if (Object.keys(generationConfig).length > 0) out.generationConfig = generationConfig;
  return out;
}

function geminiResponseToOpenai(gemJson, requestedModel) {
  const candidate = gemJson?.candidates?.[0] || {};
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const text = parts.map((p) => p?.text || '').join('');
  const usageMeta = gemJson?.usageMetadata || {};
  const promptTokens = Number(usageMeta.promptTokenCount || 0);
  const completionTokens = Number(usageMeta.candidatesTokenCount || 0);

  return {
    id: `chatcmpl-${crypto.randomBytes(6).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel || 'gemini',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: candidate.finishReason === 'MAX_TOKENS' ? 'length' : 'stop',
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: Number(usageMeta.totalTokenCount || promptTokens + completionTokens),
    },
  };
}

class SSELineParser {
  constructor() {
    this.buffer = '';
    this.event = '';
    this.dataLines = [];
  }

  push(chunkStr) {
    const events = [];
    this.buffer += chunkStr.replace(/\r\n/g, '\n');
    let nlIndex;
    while ((nlIndex = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nlIndex);
      this.buffer = this.buffer.slice(nlIndex + 1);
      if (line === '') {
        if (this.dataLines.length > 0 || this.event) {
          events.push({
            event: this.event || 'message',
            data: this.dataLines.join('\n'),
          });
        }
        this.event = '';
        this.dataLines = [];
      } else if (line.startsWith('event:')) {
        this.event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        this.dataLines.push(line.slice(5).trimStart());
      }
    }
    return events;
  }

  flush() {
    const events = [];
    if (this.buffer.trim()) {
      const tail = this.buffer.trim();
      if (tail.startsWith('data:')) this.dataLines.push(tail.slice(5).trimStart());
    }
    this.buffer = '';
    if (this.dataLines.length > 0 || this.event) {
      events.push({ event: this.event || 'message', data: this.dataLines.join('\n') });
    }
    this.event = '';
    this.dataLines = [];
    return events;
  }
}

export function createGatewayServer(options = {}) {
  const store = options.store || new LLMConfigStore(options.rootDir || process.env.LLM_ROOT_DIR || process.cwd());
  const token = options.token ?? process.env.LLM_GATEWAY_TOKEN ?? '';
  const cooldownMs = Number(options.cooldownMs ?? 15000);
  const upstreamTimeoutMs = Number(options.upstreamTimeoutMs ?? 120000);
  const discoverEndpoints = options.discoverEndpoints || {};
  const maskingRuntime = options.maskingRuntime || new PrivacyMaskingRuntime(store.rootDir);

  const cooldowns = new Map();
  const usageBuffer = [];
  const budgetTracker = options.budgetTracker || createBudgetTracker({ now: options.now });

  function budgetHeaders(sessionId) {
    const cfg = store.getBudget();
    if (!cfg.enabled) return {};
    const rem = budgetTracker.remaining(sessionId, cfg);
    const headers = {};
    const tokenRems = [rem.tokensPerHour, rem.tokensPerDay].filter((v) => v !== null);
    if (tokenRems.length > 0) headers['X-Canvas-LLM-Budget-Remaining-Tokens'] = String(Math.min(...tokenRems));
    if (rem.requestsPerMinute !== null) {
      headers['X-Canvas-LLM-Budget-Remaining-Requests'] = String(rem.requestsPerMinute);
    }
    return headers;
  }

  function debitBudget(sessionId, tokens) {
    if (store.getBudget().enabled) budgetTracker.debit(sessionId, tokens);
  }

  function recordUsage(entry) {
    usageBuffer.push(entry);
    if (usageBuffer.length > MAX_USAGE_ENTRIES) {
      usageBuffer.shift();
    }
  }

  function getUsageSnapshot() {
    const entries = [...usageBuffer].reverse();
    const total = entries.length;
    const failovers = entries.filter((e) => e.failover).length;
    const errors = entries.filter((e) => e.status >= 400 || e.status === 0).length;
    const avgLatencyMs =
      total > 0 ? Math.round(entries.reduce((acc, e) => acc + (e.latencyMs || 0), 0) / total) : 0;
    const totalTokens = entries.reduce((acc, e) => acc + (e.totalTokens || 0), 0);
    const totalMaskedSecrets = entries.reduce((acc, e) => acc + (e.maskedSecrets || 0), 0);

    const budgetCfg = store.getBudget();
    const budgetSnap = budgetCfg.enabled
      ? budgetTracker.snapshot(budgetCfg)
      : { sessions: [], warnings: [] };

    return {
      entries,
      budget: { ...budgetCfg, ...budgetSnap },
      stats: {
        totalRequests: total,
        failoverCount: failovers,
        failoverRate: total > 0 ? Number(((failovers / total) * 100).toFixed(1)) : 0,
        errorCount: errors,
        avgLatencyMs,
        totalTokens,
        totalMaskedSecrets,
        cacheReadTokens: entries.reduce((acc, e) => acc + (e.cacheReadTokens || 0), 0),
        cacheCreationTokens: entries.reduce((acc, e) => acc + (e.cacheCreationTokens || 0), 0),
      },
    };
  }

  function isProviderInCooldown(providerId) {
    const cd = cooldowns.get(providerId);
    if (!cd) return false;
    if (Date.now() >= cd.until) {
      cooldowns.delete(providerId);
      return false;
    }
    return true;
  }

  function markCooldown(providerId, reason) {
    cooldowns.set(providerId, {
      until: Date.now() + cooldownMs,
      reason: String(reason || 'error'),
    });
  }

  function resolveTargets(requestedModel, routeHeader) {
    const cfg = store.getRawConfig();
    const enabledProviders = (cfg.providers || []).filter((p) => p.enabled !== false);
    const providerMap = new Map(enabledProviders.map((p) => [p.id, p]));

    const findRoute = (key) => {
      if (!key) return null;
      const needle = String(key).trim().toLowerCase();
      return (
        (cfg.routes || []).find(
          (r) =>
            r.enabled !== false &&
            (r.id.toLowerCase() === needle || r.name.toLowerCase() === needle)
        ) || null
      );
    };

    let matchedRoute = findRoute(routeHeader);
    let routeUsed = matchedRoute?.id || '';

    if (!matchedRoute) {
      if (!requestedModel || requestedModel === 'default') {
        matchedRoute = findRoute(cfg.defaultRoute);
      } else {
        matchedRoute = findRoute(requestedModel);
      }
      if (matchedRoute) routeUsed = matchedRoute.id;
    }

    let targets = [];
    if (matchedRoute) {
      for (const t of matchedRoute.targets || []) {
        const provider = providerMap.get(t.providerId);
        if (provider) {
          targets.push({
            provider,
            model: t.model || provider.models?.[0] || requestedModel,
          });
        }
      }
    }

    if (targets.length === 0 && requestedModel && requestedModel.includes('/')) {
      const slash = requestedModel.indexOf('/');
      const maybeProvId = requestedModel.slice(0, slash);
      const restModel = requestedModel.slice(slash + 1);
      const directProvider = providerMap.get(maybeProvId);
      if (directProvider) {
        targets.push({ provider: directProvider, model: restModel });
      }
    }

    if (targets.length === 0 && requestedModel) {
      for (const p of enabledProviders) {
        if (Array.isArray(p.models) && p.models.includes(requestedModel)) {
          targets.push({ provider: p, model: requestedModel });
        }
      }
    }

    if (targets.length === 0 && enabledProviders.length > 0) {
      const lower = String(requestedModel || '').toLowerCase();
      const sorted = [...enabledProviders].sort((a, b) => {
        const score = (p) => {
          if (lower.startsWith('claude') && p.type === 'anthropic') return 3;
          if (lower.startsWith('gemini') && p.type === 'gemini') return 3;
          if ((lower.startsWith('gpt') || lower.startsWith('o1') || lower.startsWith('o3')) && p.type === 'openai') return 3;
          return 1;
        };
        return score(b) - score(a);
      });
      targets = sorted.map((p) => ({
        provider: p,
        model: requestedModel || p.models?.[0] || '',
      }));
    }

    if (targets.length > 1) {
      const healthy = targets.filter((t) => !isProviderInCooldown(t.provider.id));
      const cooled = targets.filter((t) => isProviderInCooldown(t.provider.id));
      targets = [...healthy, ...cooled];
    }

    return { targets, routeUsed };
  }

  function buildUpstreamRequest(inboundProtocol, body, target, rawUrlPath) {
    const { provider, model } = target;
    const providerProto = getProviderProtocol(provider);
    const isStream = Boolean(body?.stream) || (inboundProtocol === 'gemini' && rawUrlPath.includes('streamGenerateContent'));
    const headers = { 'Content-Type': 'application/json' };
    let url = '';
    let payload = body;

    if (providerProto === 'anthropic') {
      const root = provider.baseUrl.replace(/\/v1$/, '');
      url = `${root}/v1/messages`;
      if (provider.apiKey) headers['x-api-key'] = provider.apiKey;
      headers['anthropic-version'] = '2023-06-01';

      if (inboundProtocol === 'anthropic') {
        payload = { ...body, model: model || body.model };
      } else if (inboundProtocol === 'openai-responses') {
        payload = openaiRequestToAnthropic(responsesRequestToOpenaiChat(body, model), model);
      } else {
        payload = openaiRequestToAnthropic(body, model);
      }
      if (isStream) payload.stream = true;
      return { url, headers, payload, providerProto, translated: inboundProtocol !== 'anthropic', isStream };
    }

    if (providerProto === 'gemini') {
      const root = provider.baseUrl.replace(/\/v1beta$/, '');
      const cleanModel = (model || 'gemini-2.5-flash').replace(/^models\//, '');
      const method = isStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
      url = `${root}/v1beta/models/${cleanModel}:${method}`;
      if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey;

      if (inboundProtocol === 'gemini') {
        payload = body;
      } else if (inboundProtocol === 'anthropic') {
        payload = openaiRequestToGemini(anthropicRequestToOpenai(body, cleanModel));
      } else if (inboundProtocol === 'openai-responses') {
        payload = openaiRequestToGemini(responsesRequestToOpenaiChat(body, cleanModel));
      } else {
        payload = openaiRequestToGemini(body);
      }
      return { url, headers, payload, providerProto, translated: inboundProtocol !== 'gemini', isStream };
    }

    // OpenAI / openai-compatible / ollama / magpie
    const base = provider.baseUrl.endsWith('/v1') || provider.baseUrl.includes('/v1')
      ? provider.baseUrl
      : `${provider.baseUrl}/v1`;
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

    if (inboundProtocol === 'openai-responses' && (provider.type === 'openai' || provider.type === 'magpie')) {
      url = `${base}/responses`;
      payload = { ...body, model: model || body.model };
      return { url, headers, payload, providerProto: 'openai-responses', translated: false, isStream };
    }

    url = `${base}/chat/completions`;
    if (inboundProtocol === 'anthropic') {
      payload = anthropicRequestToOpenai(body, model);
    } else if (inboundProtocol === 'openai-responses') {
      payload = responsesRequestToOpenaiChat(body, model);
    } else {
      payload = { ...body, model: model || body.model };
    }
    if (isStream) payload.stream = true;
    return {
      url,
      headers,
      payload,
      providerProto: 'openai-chat',
      translated: inboundProtocol !== 'openai-chat',
      isStream,
    };
  }

  async function handleGatewayInference(req, res, urlObj, inboundProtocol, sessionId) {
    const started = Date.now();
    const origin = String(req.headers.origin || '');
    const routeHeader = String(req.headers['x-canvas-llm-route'] || req.headers['x-canvas-session-route'] || '').trim();

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      writeJson(res, 400, { error: { message: `Invalid JSON: ${err.message}` } }, origin);
      return;
    }

    let requestedModel = String(body?.model || '').trim();
    if (inboundProtocol === 'gemini' && !requestedModel) {
      const m = urlObj.pathname.match(/\/v1beta\/models\/([^/:]+)/);
      if (m) requestedModel = m[1];
    }

    // Per-session budget gate: runs before any provider is touched, so no failover/cooldown is triggered.
    const budgetCfg = store.getBudget();
    const budgetSession = sessionId || 'gateway';
    if (budgetCfg.enabled) {
      const verdict = budgetTracker.admit(budgetSession, budgetCfg);
      if (!verdict.allowed) {
        const message = `Session budget exceeded (${verdict.dimension}: ${verdict.used}/${verdict.limit}). Retry in ${verdict.retryAfterSeconds}s.`;
        recordUsage({
          id: crypto.randomBytes(6).toString('hex'),
          timestamp: new Date().toISOString(),
          sessionId,
          route: routeHeader || '',
          requestedModel,
          providerId: 'budget',
          providerName: 'Budget',
          model: requestedModel,
          protocol: inboundProtocol,
          failover: false,
          status: 429,
          latencyMs: Date.now() - started,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          maskedSecrets: 0,
          error: message,
        });
        writeJson(
          res,
          429,
          {
            type: 'error',
            error: {
              type: 'rate_limit_error',
              code: 'canvas_budget_exceeded',
              message,
              dimension: verdict.dimension,
              limit: verdict.limit,
              used: verdict.used,
              retry_after_seconds: verdict.retryAfterSeconds,
            },
          },
          origin,
          {
            'Retry-After': String(verdict.retryAfterSeconds),
            'X-Canvas-LLM-Budget-Exceeded': verdict.dimension,
            ...budgetHeaders(budgetSession),
          }
        );
        return;
      }
    }

    const { targets, routeUsed } = resolveTargets(requestedModel, routeHeader);
    if (targets.length === 0) {
      const latencyMs = Date.now() - started;
      recordUsage({
        id: crypto.randomBytes(6).toString('hex'),
        timestamp: new Date().toISOString(),
        sessionId,
        route: routeUsed || routeHeader || '',
        requestedModel,
        providerId: 'none',
        providerName: 'None',
        model: requestedModel,
        protocol: inboundProtocol,
        failover: false,
        status: 503,
        latencyMs,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        maskedSecrets: 0,
        error: 'No enabled LLM providers matched',
      });
      writeJson(
        res,
        503,
        { error: { message: 'No enabled LLM providers available for this request', type: 'service_unavailable' } },
        origin
      );
      return;
    }

    // Apply bidirectional Privacy Masking once on outbound payload if configured
    const maskConfig = store.getMasking();
    const maskSession = maskingRuntime
      ? maskingRuntime.createMaskSession(maskConfig)
      : {
          maskJson: (obj) => ({ payload: obj, maskedCount: 0, categories: [] }),
          unmaskText: (txt) => txt,
          unmaskJson: (obj) => obj,
          createStreamUnmasker: () => ({ push: (c) => c, flush: () => '' }),
        };

    let lastStatus = 502;
    let lastErrorText = 'All upstream targets failed';
    let lastErrorHeaders = {};
    let lastErrorMessage = '';

    for (let idx = 0; idx < targets.length; idx++) {
      const target = targets[idx];
      const attemptStarted = Date.now();
      const built = buildUpstreamRequest(inboundProtocol, body, target, urlObj.pathname);
      const maskedOut = maskSession.maskJson(built.payload);

      let upstreamRes;
      try {
        upstreamRes = await fetch(built.url, {
          method: 'POST',
          headers: built.headers,
          body: JSON.stringify(maskedOut.payload),
          signal: AbortSignal.timeout(upstreamTimeoutMs),
        });
      } catch (err) {
        markCooldown(target.provider.id, err?.message || 'network error');
        lastErrorMessage = err?.message || 'network error';
        lastStatus = 502;
        lastErrorText = JSON.stringify({
          error: { message: `Upstream connection error (${target.provider.name}): ${err?.message || err}` },
        });
        continue;
      }

      if (upstreamRes.status === 429 || upstreamRes.status >= 500) {
        markCooldown(target.provider.id, `HTTP ${upstreamRes.status}`);
        lastErrorMessage = `HTTP ${upstreamRes.status}`;
        lastStatus = upstreamRes.status;
        lastErrorText = await upstreamRes.text().catch(() => '');
        const ra = upstreamRes.headers.get('retry-after');
        if (ra) lastErrorHeaders['Retry-After'] = ra;
        continue;
      }

      const contentType = upstreamRes.headers.get('content-type') || '';
      const failover = idx > 0;

      // Non-2xx client error (400/401/403/404) - pass back without cooldown
      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        const latencyMs = Date.now() - started;
        recordUsage({
          id: crypto.randomBytes(6).toString('hex'),
          timestamp: new Date().toISOString(),
          sessionId,
          route: routeUsed || routeHeader || '',
          requestedModel: requestedModel || target.model,
          providerId: target.provider.id,
          providerName: target.provider.name,
          model: target.model,
          protocol: inboundProtocol,
          failover,
          status: upstreamRes.status,
          latencyMs,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          maskedSecrets: maskedOut.maskedCount,
        });
        res.writeHead(upstreamRes.status, {
          'Content-Type': contentType || 'application/json; charset=utf-8',
        });
        res.end(errText);
        return;
      }

      // Streaming SSE handling
      if (built.isStream && contentType.includes('text/event-stream') && upstreamRes.body) {
        const outHeaders = {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Canvas-LLM-Provider': target.provider.id,
          'X-Canvas-LLM-Failover': failover ? 'true' : 'false',
          ...budgetHeaders(budgetSession),
        };
        if (origin && isLoopbackOrigin(origin)) {
          outHeaders['Access-Control-Allow-Origin'] = origin;
          outHeaders.Vary = 'Origin';
        }
        res.writeHead(200, outHeaders);

        const decoder = new TextDecoder();
        const streamUnmasker = maskSession.createStreamUnmasker();
        const parser = new SSELineParser();
        let promptTokens = 0;
        let completionTokens = 0;
        let cacheReadTokens = 0;
        let cacheCreationTokens = 0;

        // OpenAI <- Anthropic stream translation state
        let oaiStreamId = `chatcmpl-${crypto.randomBytes(6).toString('hex')}`;
        let sentOaiRole = false;
        let activeToolCallIdx = -1;

        // Anthropic <- OpenAI stream translation state
        const anthMsgId = `msg_${crypto.randomBytes(6).toString('hex')}`;
        let sentAnthStart = false;
        let anthTextBlockOpen = false;
        let anthBlockIndex = 0;
        const anthToolBlocks = new Map();

        const writeEvent = (chunk) => {
          if (chunk) res.write(chunk);
        };

        const processEvents = (events) => {
          for (const ev of events) {
            if (!ev.data) continue;
            if (ev.data === '[DONE]') {
              const tail = streamUnmasker.flush();
              if (tail) {
                if (inboundProtocol === 'openai-chat') {
                  writeEvent(
                    `data: ${JSON.stringify({
                      id: oaiStreamId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: requestedModel || target.model,
                      choices: [{ index: 0, delta: { content: tail }, finish_reason: null }],
                    })}\n\n`
                  );
                } else if (inboundProtocol === 'anthropic' && anthTextBlockOpen) {
                  writeEvent(
                    `event: content_block_delta\ndata: ${JSON.stringify({
                      type: 'content_block_delta',
                      index: anthBlockIndex,
                      delta: { type: 'text_delta', text: tail },
                    })}\n\n`
                  );
                }
              }
              if (inboundProtocol === 'anthropic' && built.providerProto === 'openai-chat') {
                if (!sentAnthStart) {
                  sentAnthStart = true;
                  writeEvent(
                    `event: message_start\ndata: ${JSON.stringify({
                      type: 'message_start',
                      message: {
                        id: anthMsgId,
                        type: 'message',
                        role: 'assistant',
                        model: requestedModel || target.model,
                        content: [],
                        stop_reason: null,
                        usage: { input_tokens: promptTokens, output_tokens: 0 },
                      },
                    })}\n\n`
                  );
                }
                if (anthTextBlockOpen) {
                  writeEvent(
                    `event: content_block_stop\ndata: ${JSON.stringify({
                      type: 'content_block_stop',
                      index: anthBlockIndex,
                    })}\n\n`
                  );
                  anthTextBlockOpen = false;
                  anthBlockIndex++;
                }
                for (const [, tb] of anthToolBlocks) {
                  writeEvent(
                    `event: content_block_stop\ndata: ${JSON.stringify({
                      type: 'content_block_stop',
                      index: tb.anthIndex,
                    })}\n\n`
                  );
                }
                writeEvent(
                  `event: message_delta\ndata: ${JSON.stringify({
                    type: 'message_delta',
                    delta: { stop_reason: anthToolBlocks.size > 0 ? 'tool_use' : 'end_turn', stop_sequence: null },
                    usage: { output_tokens: completionTokens },
                  })}\n\n`
                );
                writeEvent(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
              } else {
                writeEvent('data: [DONE]\n\n');
              }
              continue;
            }

            let parsed = null;
            try {
              parsed = JSON.parse(ev.data);
            } catch {
              parsed = null;
            }

            if (!parsed) {
              const safe = maskSession.unmaskText(ev.data);
              writeEvent(
                ev.event && ev.event !== 'message'
                  ? `event: ${ev.event}\ndata: ${safe}\n\n`
                  : `data: ${safe}\n\n`
              );
              continue;
            }

            // Capture usage metrics if present
            if (parsed.usage) {
              promptTokens = Number(parsed.usage.prompt_tokens ?? parsed.usage.input_tokens ?? promptTokens);
              completionTokens = Number(parsed.usage.completion_tokens ?? parsed.usage.output_tokens ?? completionTokens);
              const c = extractCacheTokens(parsed.usage);
              if (c.cacheReadTokens > 0) cacheReadTokens = c.cacheReadTokens;
              if (c.cacheCreationTokens > 0) cacheCreationTokens = c.cacheCreationTokens;
            }
            if (parsed.message?.usage) {
              promptTokens = Number(parsed.message.usage.input_tokens ?? promptTokens);
              const c = extractCacheTokens(parsed.message.usage);
              if (c.cacheReadTokens > 0) cacheReadTokens = c.cacheReadTokens;
              if (c.cacheCreationTokens > 0) cacheCreationTokens = c.cacheCreationTokens;
            }

            // Passthrough same protocol (applying safe stream unmasking on text deltas)
            if (inboundProtocol === built.providerProto) {
              if (parsed.choices?.[0]?.delta?.content) {
                parsed.choices[0].delta.content = streamUnmasker.push(parsed.choices[0].delta.content);
              } else if (parsed.delta?.text) {
                parsed.delta.text = streamUnmasker.push(parsed.delta.text);
              } else {
                parsed = maskSession.unmaskJson(parsed);
              }
              writeEvent(
                ev.event && ev.event !== 'message'
                  ? `event: ${ev.event}\ndata: ${JSON.stringify(parsed)}\n\n`
                  : `data: ${JSON.stringify(parsed)}\n\n`
              );
              continue;
            }

            // Translate Anthropic SSE -> OpenAI Chat SSE
            if (inboundProtocol === 'openai-chat' && built.providerProto === 'anthropic') {
              const evtType = parsed.type || ev.event;
              if (evtType === 'message_start') {
                oaiStreamId = parsed.message?.id || oaiStreamId;
                if (!sentOaiRole) {
                  sentOaiRole = true;
                  writeEvent(
                    `data: ${JSON.stringify({
                      id: oaiStreamId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: requestedModel || target.model,
                      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
                    })}\n\n`
                  );
                }
              } else if (evtType === 'content_block_start') {
                if (parsed.content_block?.type === 'tool_use') {
                  activeToolCallIdx++;
                  writeEvent(
                    `data: ${JSON.stringify({
                      id: oaiStreamId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: requestedModel || target.model,
                      choices: [
                        {
                          index: 0,
                          delta: {
                            tool_calls: [
                              {
                                index: activeToolCallIdx,
                                id: parsed.content_block.id || `call_${activeToolCallIdx}`,
                                type: 'function',
                                function: { name: parsed.content_block.name || 'tool', arguments: '' },
                              },
                            ],
                          },
                          finish_reason: null,
                        },
                      ],
                    })}\n\n`
                  );
                }
              } else if (evtType === 'content_block_delta') {
                if (parsed.delta?.type === 'text_delta') {
                  const txt = streamUnmasker.push(parsed.delta.text || '');
                  if (txt) {
                    writeEvent(
                      `data: ${JSON.stringify({
                        id: oaiStreamId,
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: requestedModel || target.model,
                        choices: [{ index: 0, delta: { content: txt }, finish_reason: null }],
                      })}\n\n`
                    );
                  }
                } else if (parsed.delta?.type === 'input_json_delta') {
                  writeEvent(
                    `data: ${JSON.stringify({
                      id: oaiStreamId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: requestedModel || target.model,
                      choices: [
                        {
                          index: 0,
                          delta: {
                            tool_calls: [
                              {
                                index: Math.max(0, activeToolCallIdx),
                                function: { arguments: parsed.delta.partial_json || '' },
                              },
                            ],
                          },
                          finish_reason: null,
                        },
                      ],
                    })}\n\n`
                  );
                }
              } else if (evtType === 'message_delta') {
                const tail = streamUnmasker.flush();
                if (tail) {
                  writeEvent(
                    `data: ${JSON.stringify({
                      id: oaiStreamId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: requestedModel || target.model,
                      choices: [{ index: 0, delta: { content: tail }, finish_reason: null }],
                    })}\n\n`
                  );
                }
                const stopReason =
                  parsed.delta?.stop_reason === 'tool_use'
                    ? 'tool_calls'
                    : parsed.delta?.stop_reason === 'max_tokens'
                      ? 'length'
                      : 'stop';
                writeEvent(
                  `data: ${JSON.stringify({
                    id: oaiStreamId,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: requestedModel || target.model,
                    choices: [{ index: 0, delta: {}, finish_reason: stopReason }],
                    usage: {
                      prompt_tokens: promptTokens,
                      completion_tokens: completionTokens,
                      total_tokens: promptTokens + completionTokens,
                    },
                  })}\n\n`
                );
              } else if (evtType === 'message_stop') {
                writeEvent('data: [DONE]\n\n');
              }
              continue;
            }

            // Translate OpenAI Chat SSE -> Anthropic SSE
            if (inboundProtocol === 'anthropic' && built.providerProto === 'openai-chat') {
              if (!sentAnthStart) {
                sentAnthStart = true;
                writeEvent(
                  `event: message_start\ndata: ${JSON.stringify({
                    type: 'message_start',
                    message: {
                      id: anthMsgId,
                      type: 'message',
                      role: 'assistant',
                      model: requestedModel || target.model,
                      content: [],
                      stop_reason: null,
                      usage: { input_tokens: promptTokens, output_tokens: 0 },
                    },
                  })}\n\n`
                );
              }
              const choice = parsed.choices?.[0];
              const delta = choice?.delta || {};
              if (typeof delta.content === 'string' && delta.content.length > 0) {
                if (!anthTextBlockOpen) {
                  anthTextBlockOpen = true;
                  writeEvent(
                    `event: content_block_start\ndata: ${JSON.stringify({
                      type: 'content_block_start',
                      index: anthBlockIndex,
                      content_block: { type: 'text', text: '' },
                    })}\n\n`
                  );
                }
                const txt = streamUnmasker.push(delta.content);
                if (txt) {
                  writeEvent(
                    `event: content_block_delta\ndata: ${JSON.stringify({
                      type: 'content_block_delta',
                      index: anthBlockIndex,
                      delta: { type: 'text_delta', text: txt },
                    })}\n\n`
                  );
                }
              }
              if (Array.isArray(delta.tool_calls)) {
                if (anthTextBlockOpen) {
                  const tail = streamUnmasker.flush();
                  if (tail) {
                    writeEvent(
                      `event: content_block_delta\ndata: ${JSON.stringify({
                        type: 'content_block_delta',
                        index: anthBlockIndex,
                        delta: { type: 'text_delta', text: tail },
                      })}\n\n`
                    );
                  }
                  writeEvent(
                    `event: content_block_stop\ndata: ${JSON.stringify({
                      type: 'content_block_stop',
                      index: anthBlockIndex,
                    })}\n\n`
                  );
                  anthTextBlockOpen = false;
                  anthBlockIndex++;
                }
                for (const tc of delta.tool_calls) {
                  const tcIdx = Number(tc.index ?? 0);
                  let entry = anthToolBlocks.get(tcIdx);
                  if (!entry) {
                    entry = { anthIndex: anthBlockIndex++ };
                    anthToolBlocks.set(tcIdx, entry);
                    writeEvent(
                      `event: content_block_start\ndata: ${JSON.stringify({
                        type: 'content_block_start',
                        index: entry.anthIndex,
                        content_block: {
                          type: 'tool_use',
                          id: tc.id || `toolu_${tcIdx}`,
                          name: tc.function?.name || 'tool',
                          input: {},
                        },
                      })}\n\n`
                    );
                  }
                  if (tc.function?.arguments) {
                    writeEvent(
                      `event: content_block_delta\ndata: ${JSON.stringify({
                        type: 'content_block_delta',
                        index: entry.anthIndex,
                        delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
                      })}\n\n`
                    );
                  }
                }
              }
            }
          }
        };

        try {
          for await (const chunk of upstreamRes.body) {
            const str = decoder.decode(chunk, { stream: true });
            processEvents(parser.push(str));
          }
          const trailingStr = decoder.decode();
          if (trailingStr) processEvents(parser.push(trailingStr));
          processEvents(parser.flush());
        } catch {
          // Stream ended early
        }

        // Flush any buffered masking tail if upstream closed without explicit [DONE]
        const leftover = streamUnmasker.flush();
        if (leftover) {
          if (inboundProtocol === 'openai-chat') {
            writeEvent(
              `data: ${JSON.stringify({
                id: oaiStreamId,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: requestedModel || target.model,
                choices: [{ index: 0, delta: { content: leftover }, finish_reason: null }],
              })}\n\n`
            );
          } else if (inboundProtocol === 'anthropic') {
            writeEvent(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta',
                index: anthBlockIndex,
                delta: { type: 'text_delta', text: leftover },
              })}\n\n`
            );
          }
        }

        res.end();
        debitBudget(budgetSession, promptTokens + completionTokens);
        recordUsage({
          id: crypto.randomBytes(6).toString('hex'),
          timestamp: new Date().toISOString(),
          sessionId,
          route: routeUsed || routeHeader || '',
          requestedModel: requestedModel || target.model,
          providerId: target.provider.id,
          providerName: target.provider.name,
          model: target.model,
          protocol: inboundProtocol,
          failover,
          status: 200,
          latencyMs: Date.now() - attemptStarted,
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cacheReadTokens,
          cacheCreationTokens,
          maskedSecrets: maskedOut.maskedCount,
        });
        return;
      }

      // Non-streaming JSON response
      const rawText = await upstreamRes.text();
      let upstreamJson;
      try {
        upstreamJson = JSON.parse(rawText);
      } catch {
        res.writeHead(200, { 'Content-Type': contentType || 'text/plain; charset=utf-8' });
        res.end(maskSession.unmaskText(rawText));
        return;
      }

      let finalJson = upstreamJson;
      if (inboundProtocol === 'openai-chat') {
        if (built.providerProto === 'anthropic') {
          finalJson = anthropicResponseToOpenai(upstreamJson, requestedModel || target.model);
        } else if (built.providerProto === 'gemini') {
          finalJson = geminiResponseToOpenai(upstreamJson, requestedModel || target.model);
        }
      } else if (inboundProtocol === 'anthropic') {
        if (built.providerProto === 'openai-chat') {
          finalJson = openaiResponseToAnthropic(upstreamJson, requestedModel || target.model);
        }
      } else if (inboundProtocol === 'openai-responses') {
        if (built.providerProto !== 'openai-responses') {
          const asChat =
            built.providerProto === 'anthropic'
              ? anthropicResponseToOpenai(upstreamJson, requestedModel || target.model)
              : built.providerProto === 'gemini'
                ? geminiResponseToOpenai(upstreamJson, requestedModel || target.model)
                : upstreamJson;
          finalJson = openaiChatToResponsesJson(asChat, requestedModel || target.model);
        }
      }

      finalJson = maskSession.unmaskJson(finalJson);

      const promptTokens = Number(
        finalJson?.usage?.prompt_tokens ?? finalJson?.usage?.input_tokens ?? 0
      );
      const completionTokens = Number(
        finalJson?.usage?.completion_tokens ?? finalJson?.usage?.output_tokens ?? 0
      );
      const totalTokens = Number(finalJson?.usage?.total_tokens ?? promptTokens + completionTokens);
      const cacheTokens = extractCacheTokens(upstreamJson?.usage, upstreamJson?.usageMetadata);
      debitBudget(budgetSession, totalTokens);

      recordUsage({
        id: crypto.randomBytes(6).toString('hex'),
        timestamp: new Date().toISOString(),
        sessionId,
        route: routeUsed || routeHeader || '',
        requestedModel: requestedModel || target.model,
        providerId: target.provider.id,
        providerName: target.provider.name,
        model: target.model,
        protocol: inboundProtocol,
        failover,
        status: upstreamRes.status,
        latencyMs: Date.now() - attemptStarted,
        promptTokens,
        completionTokens,
        totalTokens,
        cacheReadTokens: cacheTokens.cacheReadTokens,
        cacheCreationTokens: cacheTokens.cacheCreationTokens,
        maskedSecrets: maskedOut.maskedCount,
      });

      const respHeaders = {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Canvas-LLM-Provider': target.provider.id,
        'X-Canvas-LLM-Failover': failover ? 'true' : 'false',
        ...budgetHeaders(budgetSession),
      };
      if (origin && isLoopbackOrigin(origin)) {
        respHeaders['Access-Control-Allow-Origin'] = origin;
        respHeaders.Vary = 'Origin';
      }
      res.writeHead(upstreamRes.status, respHeaders);
      res.end(JSON.stringify(finalJson));
      return;
    }

    // All targets failed with 429/5xx/network
    log.error('all upstream targets failed', {
      requestId: req.llmRequestId,
      provider: targets[targets.length - 1]?.provider?.name || 'none',
      status: lastStatus,
      error: { message: lastErrorMessage || 'All upstream targets failed' },
    });
    recordUsage({
      id: crypto.randomBytes(6).toString('hex'),
      timestamp: new Date().toISOString(),
      sessionId,
      route: routeUsed || routeHeader || '',
      requestedModel,
      providerId: targets[targets.length - 1]?.provider?.id || 'none',
      providerName: targets[targets.length - 1]?.provider?.name || 'None',
      model: targets[targets.length - 1]?.model || requestedModel,
      protocol: inboundProtocol,
      failover: targets.length > 1,
      status: lastStatus,
      latencyMs: Date.now() - started,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      maskedSecrets: 0,
    });
    res.writeHead(lastStatus, {
      'Content-Type': 'application/json; charset=utf-8',
      ...lastErrorHeaders,
    });
    res.end(lastErrorText || JSON.stringify({ error: { message: 'All LLM providers failed' } }));
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;
    const origin = String(req.headers.origin || '');

    const requestId = pickRequestId(req.headers['x-request-id']);
    req.llmRequestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    const requestStarted = Date.now();
    let requestLogged = false;
    const logRequest = () => {
      if (requestLogged) return;
      requestLogged = true;
      // Health checks succeed every few seconds; logging them is noise.
      if (pathname === '/api/llm/health' && res.statusCode === 200) return;
      log.info('request', {
        requestId,
        method: req.method,
        path: pathname,
        status: res.statusCode,
        durationMs: Date.now() - requestStarted,
      });
    };
    res.once('finish', logRequest);
    res.once('close', logRequest);

    if (!isLoopbackHostHeader(req.headers.host)) {
      writeJson(res, 403, { error: 'Forbidden host' });
      return;
    }
    if (origin && !isLoopbackOrigin(origin)) {
      writeJson(res, 403, { error: 'Forbidden origin' });
      return;
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      writeJson(res, 403, { error: 'Cross-site requests forbidden' });
      return;
    }
    if (req.method === 'OPTIONS') {
      const headers = {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, X-Session-Token, Authorization, x-api-key, x-goog-api-key, anthropic-version, x-canvas-llm-route',
      };
      if (origin && isLoopbackOrigin(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers.Vary = 'Origin';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    // Management & Discovery API (/api/llm/*)
    if (pathname.startsWith('/api/llm/')) {
      if (pathname !== '/api/llm/health') {
        const hdrToken = String(req.headers['x-session-token'] || '').trim();
        if (!timingSafeEqualStr(hdrToken, token)) {
          writeJson(res, 401, { error: 'Unauthorized' }, origin);
          return;
        }
      }

      try {
        if (pathname === '/api/llm/health' && req.method === 'GET') {
          writeJson(res, 200, { ok: true, service: 'canvas-llm-gateway' }, origin);
          return;
        }

        if (pathname === '/api/llm/discover' && req.method === 'GET') {
          const result = await discoverLocalServices(discoverEndpoints);
          writeJson(res, 200, result, origin);
          return;
        }

        if (pathname === '/api/llm/usage') {
          if (req.method === 'GET') {
            writeJson(res, 200, getUsageSnapshot(), origin);
            return;
          }
          if (req.method === 'DELETE') {
            usageBuffer.length = 0;
            writeJson(res, 200, { ok: true }, origin);
            return;
          }
        }

        if (pathname === '/api/llm/masking') {
          if (req.method === 'GET') {
            const cfg = store.getMasking();
            const runtimeInfo = maskingRuntime
              ? maskingRuntime.inspectConfig(cfg)
              : { detectedEnvCount: 0, maskedSecretsTotal: getUsageSnapshot().stats.totalMaskedSecrets };
            writeJson(res, 200, { ...cfg, ...runtimeInfo }, origin);
            return;
          }
          if (req.method === 'PUT' || req.method === 'POST') {
            const body = await readJsonBody(req);
            const updated = store.updateMasking(body);
            const runtimeInfo = maskingRuntime
              ? maskingRuntime.inspectConfig(updated)
              : { detectedEnvCount: 0, maskedSecretsTotal: getUsageSnapshot().stats.totalMaskedSecrets };
            writeJson(res, 200, { ...updated, ...runtimeInfo }, origin);
            return;
          }
        }

        if (pathname === '/api/llm/budget') {
          if (req.method === 'GET') {
            writeJson(res, 200, store.getBudget(), origin);
            return;
          }
          if (req.method === 'PUT' || req.method === 'POST') {
            const body = await readJsonBody(req);
            writeJson(res, 200, store.updateBudget(body), origin);
            return;
          }
        }

        if (pathname === '/api/llm/providers/test' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await testProviderConnection(body, store);
          writeJson(res, 200, result, origin);
          return;
        }

        if (pathname === '/api/llm/providers' || pathname.startsWith('/api/llm/providers/')) {
          const idFromPath = pathname.startsWith('/api/llm/providers/')
            ? decodeURIComponent(pathname.slice('/api/llm/providers/'.length))
            : '';

          if (req.method === 'GET') {
            writeJson(res, 200, { providers: store.listProviders() }, origin);
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const created = store.upsertProvider(body, true);
            writeJson(res, 201, { provider: created }, origin);
            return;
          }
          if (req.method === 'PUT') {
            const body = await readJsonBody(req);
            const targetId = idFromPath || body.id;
            const updated = store.upsertProvider({ ...body, id: targetId }, false);
            writeJson(res, 200, { provider: updated }, origin);
            return;
          }
          if (req.method === 'DELETE') {
            const targetId = idFromPath || urlObj.searchParams.get('id') || (await readJsonBody(req).catch(() => ({}))).id;
            if (!targetId) {
              writeJson(res, 400, { error: 'Provider id is required' }, origin);
              return;
            }
            const ok = store.deleteProvider(targetId);
            writeJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Provider not found' }, origin);
            return;
          }
        }

        if (pathname === '/api/llm/routes' || pathname.startsWith('/api/llm/routes/')) {
          const idFromPath = pathname.startsWith('/api/llm/routes/')
            ? decodeURIComponent(pathname.slice('/api/llm/routes/'.length))
            : '';

          if (req.method === 'GET') {
            writeJson(res, 200, store.listRoutes(), origin);
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            if (body?.action === 'setDefault') {
              const def = store.setDefaultRoute(body.defaultRoute || '');
              writeJson(res, 200, { defaultRoute: def }, origin);
              return;
            }
            const created = store.upsertRoute(body, true);
            writeJson(res, 201, { route: created, defaultRoute: store.getRawConfig().defaultRoute }, origin);
            return;
          }
          if (req.method === 'PUT') {
            const body = await readJsonBody(req);
            if (idFromPath === 'default' || body?.action === 'setDefault') {
              const def = store.setDefaultRoute(body.defaultRoute || '');
              writeJson(res, 200, { defaultRoute: def }, origin);
              return;
            }
            const targetId = idFromPath || body.id;
            const updated = store.upsertRoute({ ...body, id: targetId }, false);
            writeJson(res, 200, { route: updated, defaultRoute: store.getRawConfig().defaultRoute }, origin);
            return;
          }
          if (req.method === 'DELETE') {
            const targetId = idFromPath || urlObj.searchParams.get('id') || (await readJsonBody(req).catch(() => ({}))).id;
            if (!targetId) {
              writeJson(res, 400, { error: 'Route id is required' }, origin);
              return;
            }
            const ok = store.deleteRoute(targetId);
            writeJson(
              res,
              ok ? 200 : 404,
              ok ? { ok: true, defaultRoute: store.getRawConfig().defaultRoute } : { error: 'Route not found' },
              origin
            );
            return;
          }
        }

        writeJson(res, 404, { error: 'Not found' }, origin);
      } catch (err) {
        writeJson(res, 400, { error: String(err?.message || err) }, origin);
      }
      return;
    }

    // LLM Gateway protocol endpoints (/v1/*, /v1beta/*)
    if (pathname.startsWith('/v1/') || pathname.startsWith('/v1beta/')) {
      const auth = extractGatewayAuth(req, urlObj, token);
      if (!auth.ok) {
        writeJson(
          res,
          401,
          { error: { message: 'Invalid gateway session key', type: 'authentication_error' } },
          origin
        );
        return;
      }

      if (pathname === '/v1/models' && req.method === 'GET') {
        const cfg = store.getRawConfig();
        const data = [];
        for (const r of cfg.routes || []) {
          if (r.enabled === false) continue;
          data.push({
            id: r.id,
            object: 'model',
            owned_by: 'canvas-route',
            name: r.name,
            is_default: r.id === cfg.defaultRoute,
          });
        }
        for (const p of cfg.providers || []) {
          if (p.enabled === false) continue;
          for (const m of p.models || []) {
            data.push({
              id: `${p.id}/${m}`,
              object: 'model',
              owned_by: p.id,
              provider_type: p.type,
              model: m,
            });
          }
        }
        writeJson(res, 200, { object: 'list', data }, origin);
        return;
      }

      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        await handleGatewayInference(req, res, urlObj, 'openai-chat', auth.sessionId);
        return;
      }
      if (pathname === '/v1/responses' && req.method === 'POST') {
        await handleGatewayInference(req, res, urlObj, 'openai-responses', auth.sessionId);
        return;
      }
      if (pathname === '/v1/messages' && req.method === 'POST') {
        await handleGatewayInference(req, res, urlObj, 'anthropic', auth.sessionId);
        return;
      }
      if (pathname.startsWith('/v1beta/models/') && req.method === 'POST') {
        await handleGatewayInference(req, res, urlObj, 'gemini', auth.sessionId);
        return;
      }

      writeJson(res, 404, { error: { message: `Unsupported gateway endpoint: ${pathname}` } }, origin);
      return;
    }

    writeJson(res, 404, { error: 'Not found' });
  });

  return {
    server,
    store,
    getUsageSnapshot,
    clearCooldowns: () => cooldowns.clear(),
  };
}

const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();

if (isMainModule) {
  const host = process.env.LLM_GATEWAY_HOST || '127.0.0.1';
  const port = Number(process.env.LLM_GATEWAY_PORT || 4579);
  const rootDir = process.env.LLM_ROOT_DIR || process.cwd();
  const token = process.env.LLM_GATEWAY_TOKEN || '';

  if (!token) {
    log.warn('LLM_GATEWAY_TOKEN is not set: every request except /api/llm/health will be refused');
  }
  const { server } = createGatewayServer({ rootDir, token });
  server.listen(port, host, () => {
    log.info('Listening on', { url: `http://${host}:${port}`, root: rootDir });
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
