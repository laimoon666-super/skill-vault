/**
 * Shared Relay Client for Universal Browser Bridge.
 *
 * Automatically checks whether the shared relay daemon is running on 127.0.0.1:18998.
 * If not, spawns it detached so multiple AI Agents (Antigravity, Claude Code, Cursor,
 * Codex, Gemini CLI, etc.) can concurrently share a single Chrome Extension connection
 * without WebSocket port conflicts.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_SCRIPT = path.join(__dirname, 'relay-daemon.mjs');

export const WS_PORT = Number(process.env.BROWSER_BRIDGE_WS_PORT) || 18999;
export const HTTP_PORT = Number(process.env.BROWSER_BRIDGE_HTTP_PORT) || 18998;
export const BASE_URL = `http://127.0.0.1:${HTTP_PORT}`;

let startupPromise = null;

async function fetchJson(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON from relay (${res.status}): ${text.slice(0, 200)}`);
    }
    return { status: res.status, ok: res.ok, data: parsed };
  } finally {
    clearTimeout(timer);
  }
}

export async function getRelayHealth() {
  try {
    const res = await fetchJson(`${BASE_URL}/health`, { method: 'GET' }, 800);
    if (res.ok && res.data?.status === 'online') {
      return res.data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function ensureRelayRunning() {
  const existing = await getRelayHealth();
  if (existing) return existing;

  if (!startupPromise) {
    startupPromise = (async () => {
      const child = spawn(process.execPath, [RELAY_SCRIPT], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          BROWSER_BRIDGE_WS_PORT: String(WS_PORT),
          BROWSER_BRIDGE_HTTP_PORT: String(HTTP_PORT),
        },
      });
      child.unref();

      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const health = await getRelayHealth();
        if (health) return health;
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`Shared relay daemon did not become ready on ${BASE_URL} within 6s`);
    })().finally(() => {
      startupPromise = null;
    });
  }

  return startupPromise;
}

export async function callRelay(action, params = {}, timeoutMs = 45000) {
  await ensureRelayRunning();
  const res = await fetchJson(
    `${BASE_URL}/${action}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params ?? {}),
    },
    timeoutMs
  );

  if (!res.ok || !res.data?.success) {
    throw new Error(res.data?.error || `Relay error (${res.status}) calling '${action}'`);
  }
  return res.data.data;
}
