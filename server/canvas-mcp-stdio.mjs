#!/usr/bin/env node
import readline from 'node:readline';

const MCP_URL = process.env.CANVAS_MCP_URL || 'http://127.0.0.1:4578/mcp';
// Inside a Canvas terminal, CANVAS_HOOK_TOKEN is the restricted agent token,
// which the /mcp endpoint accepts.
let sessionToken = process.env.CANVAS_SESSION_TOKEN || process.env.CANVAS_HOOK_TOKEN || '';

async function resolveSessionToken() {
  if (sessionToken) return sessionToken;
  const baseUrl = MCP_URL.replace(/\/mcp\/?$/, '');
  const res = await fetch(`${baseUrl}/api/bootstrap`);
  if (!res.ok) {
    throw new Error(`Failed to fetch bootstrap token (${res.status})`);
  }
  const data = await res.json();
  if (!data?.token) {
    throw new Error('No session token: set CANVAS_SESSION_TOKEN (or run inside a Canvas terminal, which sets CANVAS_HOOK_TOKEN)');
  }
  sessionToken = data.token;
  return sessionToken;
}

async function forwardRPC(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }) + '\n'
    );
    return;
  }

  try {
    const token = await resolveSessionToken();
    const res = await fetch(MCP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(msg),
    });

    if (res.status === 202 || res.status === 204) {
      return;
    }

    const text = await res.text();
    if (!res.ok) {
      if (msg.id !== undefined && msg.id !== null) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32000,
              message: `Canvas MCP HTTP ${res.status}: ${text || res.statusText}`,
            },
          }) + '\n'
        );
      }
      return;
    }

    if (text.trim()) {
      process.stdout.write(text.trim() + '\n');
    }
  } catch (err) {
    if (msg.id !== undefined && msg.id !== null) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32001,
            message: err?.message || 'Canvas MCP bridge transport error',
          },
        }) + '\n'
      );
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Process requests sequentially to preserve JSON-RPC response ordering expectations if needed
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(() => forwardRPC(trimmed));
});
