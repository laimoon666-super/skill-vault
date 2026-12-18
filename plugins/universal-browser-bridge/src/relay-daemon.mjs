/**
 * Universal Browser Bridge - Shared Relay Daemon
 *
 * Runs as a single shared background process on:
 * - WebSocket 127.0.0.1:18999 (Chrome MV3 Extension connection)
 * - HTTP RPC  127.0.0.1:18998 (Shared endpoint for MCP servers, Python SDKs, CLI, and any AI Agent)
 *
 * Protocol-compatible with both the legacy "DSH Browser Agent Bridge" extension
 * and the universal "AI Agent Browser Bridge" extension.
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const WS_PORT = Number(process.env.BROWSER_BRIDGE_WS_PORT) || 18999;
const HTTP_PORT = Number(process.env.BROWSER_BRIDGE_HTTP_PORT) || 18998;
const HOST = '127.0.0.1';

const DEFAULT_GROUP_TITLE = '🤖 AI 代操作进行中 (请勿手动干扰)';
const DEFAULT_GROUP_COLOR = 'purple';
const DEFAULT_MAX_TABS = 3;
const DEFAULT_DEDUPE_MS = 10000;
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;

const RUNTIME_DIR = path.join(os.tmpdir(), 'universal-browser-bridge');
const PID_FILE = path.join(RUNTIME_DIR, `relay-${WS_PORT}.pid`);

let extensionSocket = null;
let extensionMeta = { role: null, version: null, connectedAt: null };
let nextRequestId = 0;
const pendingRequests = new Map();
const managedTabs = new Map();
const inFlightOpen = new Map();

function normalizeUrl(rawUrl) {
  const input = String(rawUrl ?? '').trim();
  if (!input) return '';
  try {
    const parsed = new URL(input);
    const hashless = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    const search = parsed.search ? parsed.search : '';
    return `${hashless}${search}`.toLowerCase();
  } catch {
    return input.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
  }
}

function toTabRecord(tab) {
  if (!tab || typeof tab !== 'object') return null;
  const tabId = Number(tab.tabId);
  if (!Number.isFinite(tabId)) return null;
  const now = Date.now();
  return {
    tabId,
    groupId: Number.isFinite(Number(tab.groupId)) ? Number(tab.groupId) : null,
    windowId: Number.isFinite(Number(tab.windowId)) ? Number(tab.windowId) : null,
    url: typeof tab.url === 'string' ? tab.url : '',
    createdAt: Number.isFinite(Number(tab.createdAt)) ? Number(tab.createdAt) : now,
    lastUsedAt: Number.isFinite(Number(tab.lastUsedAt)) ? Number(tab.lastUsedAt) : now,
  };
}

function replaceManagedTabs(list) {
  if (!Array.isArray(list)) return false;
  managedTabs.clear();
  for (const item of list) {
    const record = toTabRecord(item);
    if (record) managedTabs.set(record.tabId, record);
  }
  return true;
}

function noteTabUsage(tabId) {
  const record = managedTabs.get(Number(tabId));
  if (record) record.lastUsedAt = Date.now();
}

function absorbOpenResult(data) {
  if (!data || typeof data.tabId !== 'number') return;
  const record = toTabRecord(data);
  if (record) managedTabs.set(record.tabId, record);
  if (Array.isArray(data.evicted)) {
    for (const evictedId of data.evicted) managedTabs.delete(Number(evictedId));
  }
}

function isExtensionConnected() {
  return extensionSocket !== null && extensionSocket.readyState === WebSocket.OPEN;
}

function sendCommand(action, params = {}, timeoutMs = 35000) {
  if (!isExtensionConnected()) {
    throw new Error(
      'Chrome 扩展尚未连接！请在 Chrome 中安装并启用「AI Agent 浏览器桥接器」' +
      '（或旧版 DSH 浏览器桥接器），确认图标显示「● 已连接」后重试。'
    );
  }

  return new Promise((resolve, reject) => {
    nextRequestId += 1;
    const reqId = nextRequestId;

    const timer = setTimeout(() => {
      pendingRequests.delete(reqId);
      reject(new Error(`指令 '${action}' 在 ${timeoutMs / 1000} 秒内未收到扩展响应 (超时)`));
    }, timeoutMs);

    pendingRequests.set(reqId, { resolve, reject, timer });

    try {
      extensionSocket.send(JSON.stringify({ id: reqId, action, params }));
    } catch (err) {
      clearTimeout(timer);
      pendingRequests.delete(reqId);
      reject(err);
    }
  });
}

async function handleOpenTab(params = {}) {
  const url = String(params.url ?? '').trim();
  if (!url) throw new Error('open_tab 需要非空 url 参数');

  const forceNew = params.forceNew === true || params.new_tab === true;
  const groupTitle = params.groupTitle || params.group_title || DEFAULT_GROUP_TITLE;
  const groupColor = params.groupColor || DEFAULT_GROUP_COLOR;
  const maxTabs = Number.isFinite(Number(params.maxTabs)) && Number(params.maxTabs) > 0
    ? Math.floor(Number(params.maxTabs))
    : DEFAULT_MAX_TABS;
  const dedupeMs = Number.isFinite(Number(params.dedupeMs)) && Number(params.dedupeMs) >= 0
    ? Math.floor(Number(params.dedupeMs))
    : DEFAULT_DEDUPE_MS;

  const dedupeKey = forceNew ? null : normalizeUrl(url);
  if (dedupeKey && inFlightOpen.has(dedupeKey)) {
    const shared = await inFlightOpen.get(dedupeKey);
    return { ...shared, deduplicated: true };
  }

  const task = (async () => {
    const data = await sendCommand(
      'open_tab',
      {
        url,
        groupTitle,
        groupColor,
        active: params.active !== false,
        reuse: !forceNew,
        forceNew,
        dedupeMs,
        maxTabs,
      },
      45000
    );
    absorbOpenResult(data);
    return { ...data, deduplicated: false };
  })();

  if (dedupeKey) {
    inFlightOpen.set(dedupeKey, task);
    const release = () => {
      if (inFlightOpen.get(dedupeKey) === task) inFlightOpen.delete(dedupeKey);
    };
    task.then(release, release);
  }

  return task;
}

async function dispatchRpcAction(action, params = {}) {
  const rawTimeout = Number(params?._timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(5000, Math.min(180000, Math.floor(rawTimeout)))
    : 35000;
  const forwardParams = params && typeof params === 'object' ? { ...params } : {};
  delete forwardParams._timeoutMs;

  if (action === 'open_tab') {
    return handleOpenTab(forwardParams);
  }

  if (action === 'attach_tab') {
    const data = await sendCommand('attach_tab', forwardParams, Math.max(timeoutMs, 45000));
    absorbOpenResult(data);
    return data;
  }

  if (action === 'query_tabs') {
    return sendCommand('query_tabs', forwardParams, Math.min(timeoutMs, 15000));
  }

  if (action === 'close_tab') {
    const data = await sendCommand('close_tab', forwardParams, timeoutMs);
    if (forwardParams.tabId !== undefined) managedTabs.delete(Number(forwardParams.tabId));
    return data;
  }

  if (action === 'cleanup_tabs' || action === 'close_all_tabs') {
    const normalized = {
      all: action === 'close_all_tabs' ? true : forwardParams.all === true,
      maxIdleMs: Number.isFinite(Number(forwardParams.maxIdleMs)) && Number(forwardParams.maxIdleMs) > 0
        ? Math.floor(Number(forwardParams.maxIdleMs))
        : DEFAULT_IDLE_TTL_MS,
      keepTabId: Number.isFinite(Number(forwardParams.keepTabId)) ? Number(forwardParams.keepTabId) : 0,
    };
    const data = await sendCommand('cleanup_tabs', normalized, timeoutMs);
    const closed = Array.isArray(data?.closed) ? data.closed.map(Number).filter(Number.isFinite) : [];
    for (const id of closed) managedTabs.delete(id);
    return data;
  }

  if (action === 'list_tabs') {
    const data = await sendCommand('list_tabs', {}, 8000);
    const remoteTabs = Array.isArray(data) ? data : data?.tabs;
    if (Array.isArray(remoteTabs)) replaceManagedTabs(remoteTabs);
    return { tabs: Array.from(managedTabs.values()) };
  }

  const data = await sendCommand(action, forwardParams, timeoutMs);
  if (forwardParams && typeof forwardParams.tabId === 'number') {
    noteTabUsage(forwardParams.tabId);
  }
  return data;
}

const wss = new WebSocketServer({ port: WS_PORT, host: HOST });

wss.on('connection', (ws) => {
  if (extensionSocket && extensionSocket !== ws) {
    try { extensionSocket.terminate(); } catch {}
  }
  extensionSocket = ws;
  extensionMeta = { role: 'chrome-extension', version: null, connectedAt: Date.now() };
  console.error(`[universal-browser-relay] Chrome extension connected on ws://${HOST}:${WS_PORT}`);

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message.toString());

      if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }

      if (data.type === 'handshake') {
        extensionMeta.version = data.version ?? 'unknown';
        extensionMeta.role = data.role ?? 'chrome-extension';
        if (Array.isArray(data.managedTabs)) replaceManagedTabs(data.managedTabs);
        else if (Array.isArray(data.tabs)) replaceManagedTabs(data.tabs);
        console.error(
          `[universal-browser-relay] Handshake v${extensionMeta.version}, ${managedTabs.size} managed tab(s)`
        );
        return;
      }

      if (data.type === 'tabs_changed') {
        if (Array.isArray(data.tabs)) replaceManagedTabs(data.tabs);
        return;
      }

      if (data.type === 'tab_closed') {
        managedTabs.delete(Number(data.tabId));
        return;
      }

      if (data.type === 'human_takeover' || data.type === 'human_resumed') {
        console.error(`[universal-browser-relay] Tab ${data.tabId}: ${data.type}`);
        return;
      }

      const id = data.id;
      if (id && pendingRequests.has(id)) {
        const { resolve, reject, timer } = pendingRequests.get(id);
        clearTimeout(timer);
        pendingRequests.delete(id);

        if (data.success) resolve(data.data);
        else reject(new Error(data.error || 'Extension reported an unknown error'));
      }
    } catch (err) {
      console.error('[universal-browser-relay] Failed to parse WS message:', err);
    }
  });

  ws.on('close', () => {
    if (extensionSocket === ws) {
      extensionSocket = null;
      console.error('[universal-browser-relay] Chrome extension disconnected');
    }
  });

  ws.on('error', (err) => {
    console.error('[universal-browser-relay] WebSocket client error:', err.message);
  });
});

wss.on('error', (err) => {
  console.error(`[universal-browser-relay] Failed to bind WS ${HOST}:${WS_PORT}:`, err.message);
  process.exit(1);
});

const httpServer = http.createServer((req, res) => {
  const sendJson = (status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end(body);
  };

  if (req.method === 'OPTIONS') {
    return sendJson(200, { status: 'ok' });
  }

  const urlObj = new URL(req.url || '/', `http://${req.headers.host || HOST}`);
  const action = urlObj.pathname.replace(/^\/+/, '');

  if (req.method === 'GET') {
    if (action === 'health' || action === 'status') {
      return sendJson(200, {
        status: 'online',
        pid: process.pid,
        extension_connected: isExtensionConnected(),
        extension_version: extensionMeta.version,
        ws_port: WS_PORT,
        http_port: HTTP_PORT,
        max_tabs: DEFAULT_MAX_TABS,
        active_tabs_count: managedTabs.size,
        active_tabs: Array.from(managedTabs.values()),
      });
    }

    if (action === 'list_tabs') {
      dispatchRpcAction('list_tabs', {})
        .then((data) => sendJson(200, { success: true, data }))
        .catch((err) => sendJson(500, { success: false, error: err.message }));
      return;
    }

    return sendJson(404, { error: 'Not Found' });
  }

  if (req.method === 'POST') {
    if (action === 'shutdown') {
      sendJson(200, { success: true, message: 'Relay daemon shutting down' });
      setTimeout(() => shutdown(0), 50);
      return;
    }

    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      let params = {};
      if (body) {
        try {
          params = JSON.parse(body);
        } catch {
          return sendJson(400, { success: false, error: 'Invalid JSON payload' });
        }
      }

      try {
        const data = await dispatchRpcAction(action, params);
        sendJson(200, { success: true, data });
      } catch (err) {
        sendJson(500, { success: false, error: err.message });
      }
    });
    return;
  }

  sendJson(405, { error: 'Method Not Allowed' });
});

httpServer.on('error', (err) => {
  console.error(`[universal-browser-relay] Failed to bind HTTP ${HOST}:${HTTP_PORT}:`, err.message);
  process.exit(1);
});

httpServer.listen(HTTP_PORT, HOST, () => {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  } catch {}
  console.error(
    `[universal-browser-relay] Listening: WS ws://${HOST}:${WS_PORT}, HTTP http://${HOST}:${HTTP_PORT}, PID=${process.pid}`
  );
});

function shutdown(code = 0) {
  for (const [, req] of pendingRequests) {
    clearTimeout(req.timer);
    req.reject(new Error('Relay daemon stopped'));
  }
  pendingRequests.clear();
  try { fs.unlinkSync(PID_FILE); } catch {}
  try { extensionSocket?.terminate(); } catch {}
  try { wss.close(); } catch {}
  try { httpServer.close(); } catch {}
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
