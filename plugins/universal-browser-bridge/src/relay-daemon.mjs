/**
 * Universal Browser Bridge - Shared Relay Daemon (v2.1.0 Multi-Profile)
 *
 * Runs as a single shared background process on:
 * - WebSocket 127.0.0.1:18999 (Multiple Chrome MV3 Extension profile connections)
 * - HTTP RPC  127.0.0.1:18998 (Shared endpoint for MCP servers, Python SDKs, CLI, and any AI Agent)
 *
 * Supports multiple Chrome profiles connected simultaneously with persistent
 * profileId/profileName labels, per-profile tab annotation, automatic tab-owner
 * routing, and explicit `profile` disambiguation. Fully backwards-compatible
 * with legacy single-profile v2.0.0 extensions.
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

const NOT_CONNECTED_MSG =
  'Chrome 扩展尚未连接！请在 Chrome 中安装并启用「AI Agent 浏览器桥接器」' +
  '（或旧版 DSH 浏览器桥接器），确认图标显示「● 已连接」后重试。';

let nextConnSeq = 0;
let nextRequestId = 0;
/** @type {Map<string, any>} */
const connections = new Map();
/** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout, connId: string }>} */
const pendingRequests = new Map();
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

function isConnOpen(conn) {
  return Boolean(conn && conn.ws && conn.ws.readyState === WebSocket.OPEN);
}

function getOpenConnections() {
  return Array.from(connections.values()).filter(isConnOpen);
}

function getDisplayName(conn) {
  return conn.profileName ? conn.profileName : `未命名账号 (${conn.profileId})`;
}

function annotateTab(conn, tab) {
  return {
    ...tab,
    profileId: conn.profileId,
    profileName: getDisplayName(conn),
  };
}

function serializeProfile(conn) {
  const activeTabs = Array.from(conn.managedTabs.values()).map((t) => annotateTab(conn, t));
  return {
    profileId: conn.profileId,
    profileName: conn.profileName || '',
    displayName: getDisplayName(conn),
    version: conn.version,
    role: conn.role,
    connectedAt: conn.connectedAt,
    activeTabsCount: activeTabs.length,
    activeTabs,
  };
}

function serializeAllProfiles() {
  return getOpenConnections().map(serializeProfile);
}

function serializeAllActiveTabs() {
  const tabs = [];
  for (const conn of getOpenConnections()) {
    for (const tab of conn.managedTabs.values()) {
      tabs.push(annotateTab(conn, tab));
    }
  }
  return tabs;
}

function formatProfilesList(conns) {
  return conns.map((c) => `${getDisplayName(c)} [${c.profileId}]`).join(', ');
}

function replaceManagedTabsForConn(conn, list) {
  if (!Array.isArray(list)) return false;
  conn.managedTabs.clear();
  for (const item of list) {
    const record = toTabRecord(item);
    if (record) {
      conn.managedTabs.set(record.tabId, record);
      conn.knownTabs.set(record.tabId, {
        tabId: record.tabId,
        windowId: record.windowId,
        url: record.url,
        groupId: record.groupId,
        managed: true,
      });
    }
  }
  return true;
}

function replaceKnownTabsForConn(conn, list) {
  if (!Array.isArray(list)) return false;
  conn.knownTabs.clear();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const tabId = Number(item.tabId);
    if (!Number.isFinite(tabId)) continue;
    conn.knownTabs.set(tabId, {
      tabId,
      windowId: Number.isFinite(Number(item.windowId)) ? Number(item.windowId) : null,
      url: typeof item.url === 'string' ? item.url : '',
      groupId: Number.isFinite(Number(item.groupId)) ? Number(item.groupId) : -1,
      managed: Boolean(item.managed) || conn.managedTabs.has(tabId),
    });
  }
  return true;
}

function noteTabUsage(conn, tabId) {
  const record = conn.managedTabs.get(Number(tabId));
  if (record) record.lastUsedAt = Date.now();
}

function absorbOpenResult(conn, data) {
  if (!data || typeof data.tabId !== 'number') return;
  const record = toTabRecord(data);
  if (record) {
    conn.managedTabs.set(record.tabId, record);
    conn.knownTabs.set(record.tabId, {
      tabId: record.tabId,
      windowId: record.windowId,
      url: record.url,
      groupId: record.groupId,
      managed: true,
    });
  }
  if (Array.isArray(data.evicted)) {
    for (const evictedId of data.evicted) {
      const id = Number(evictedId);
      conn.managedTabs.delete(id);
      conn.knownTabs.delete(id);
    }
  }
}

function rejectPendingForConn(connId, reason) {
  for (const [reqId, req] of pendingRequests.entries()) {
    if (req.connId === connId) {
      clearTimeout(req.timer);
      pendingRequests.delete(reqId);
      req.reject(new Error(reason));
    }
  }
}

function extractProfileSelector(params) {
  if (!params || typeof params !== 'object') return '';
  const raw = params.profile ?? params.profileId ?? params.profileName ?? '';
  return String(raw).trim();
}

function stripRoutingParams(params) {
  const copy = params && typeof params === 'object' ? { ...params } : {};
  delete copy._timeoutMs;
  delete copy.profile;
  delete copy.profileId;
  delete copy.profileName;
  return copy;
}

function resolveProfileBySelector(selector) {
  const open = getOpenConnections();
  if (open.length === 0) throw new Error(NOT_CONNECTED_MSG);

  const q = String(selector || '').trim().toLowerCase();
  if (!q) {
    if (open.length === 1) return open[0];
    throw new Error(
      `当前有 ${open.length} 个浏览器账号同时在线，请传入 profile 参数指定目标账号（名称或 profileId）。当前在线账号: ${formatProfilesList(open)}`
    );
  }

  // 1. Exact profileId match
  const exactId = open.filter((c) => c.profileId.toLowerCase() === q);
  if (exactId.length === 1) return exactId[0];

  // 2. Exact profileName or displayName match
  const exactName = open.filter(
    (c) => (c.profileName && c.profileName.toLowerCase() === q) || getDisplayName(c).toLowerCase() === q
  );
  if (exactName.length === 1) return exactName[0];
  if (exactName.length > 1) {
    throw new Error(
      `账号标识 "${selector}" 匹配到多个在线账号 (${formatProfilesList(exactName)})，请提供更精确的账号名称或 profileId`
    );
  }

  // 3. Unique substring match on profileName or displayName
  const subName = open.filter(
    (c) => (c.profileName && c.profileName.toLowerCase().includes(q)) || getDisplayName(c).toLowerCase().includes(q)
  );
  if (subName.length === 1) return subName[0];
  if (subName.length > 1) {
    throw new Error(
      `账号标识 "${selector}" 匹配到多个在线账号 (${formatProfilesList(subName)})，请提供更精确的账号名称或 profileId`
    );
  }

  // 4. Unique prefix match on profileId
  const prefixId = open.filter((c) => c.profileId.toLowerCase().startsWith(q));
  if (prefixId.length === 1) return prefixId[0];
  if (prefixId.length > 1) {
    throw new Error(
      `账号标识 "${selector}" 匹配到多个在线账号 (${formatProfilesList(prefixId)})，请提供更精确的账号名称或 profileId`
    );
  }

  throw new Error(
    `未找到匹配的浏览器账号 "${selector}"。当前在线账号: ${formatProfilesList(open)}`
  );
}

function sendCommandToConn(conn, action, params = {}, timeoutMs = 35000) {
  if (!isConnOpen(conn)) {
    throw new Error(`浏览器账号 ${getDisplayName(conn)} [${conn.profileId}] 已断开连接`);
  }

  return new Promise((resolve, reject) => {
    nextRequestId += 1;
    const reqId = nextRequestId;

    const timer = setTimeout(() => {
      pendingRequests.delete(reqId);
      reject(
        new Error(
          `指令 '${action}' 在账号 ${getDisplayName(conn)} 上 ${timeoutMs / 1000} 秒内未收到响应 (超时)`
        )
      );
    }, timeoutMs);

    pendingRequests.set(reqId, { resolve, reject, timer, connId: conn.connId });

    try {
      conn.ws.send(JSON.stringify({ id: reqId, action, params }));
    } catch (err) {
      clearTimeout(timer);
      pendingRequests.delete(reqId);
      reject(err);
    }
  });
}

async function refreshAllKnownTabs(timeoutMs = 8000) {
  const open = getOpenConnections();
  if (open.length === 0) throw new Error(NOT_CONNECTED_MSG);

  const settled = await Promise.allSettled(
    open.map(async (conn) => {
      const data = await sendCommandToConn(conn, 'query_tabs', {}, timeoutMs);
      const rawTabs = Array.isArray(data?.tabs) ? data.tabs : [];
      replaceKnownTabsForConn(conn, rawTabs);
      return {
        conn,
        tabs: rawTabs.map((t) => annotateTab(conn, t)),
      };
    })
  );

  const tabs = [];
  const warnings = [];
  let succeeded = 0;
  let firstError = null;

  for (let i = 0; i < settled.length; i += 1) {
    const res = settled[i];
    const conn = open[i];
    if (res.status === 'fulfilled') {
      succeeded += 1;
      tabs.push(...res.value.tabs);
    } else {
      const errMsg = res.reason?.message || String(res.reason);
      if (!firstError) firstError = res.reason;
      warnings.push(`${getDisplayName(conn)} [${conn.profileId}]: ${errMsg}`);
    }
  }

  if (succeeded === 0 && firstError) {
    throw firstError;
  }

  return {
    tabs,
    profiles: open.map(serializeProfile),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function resolveConnForTab(tabId, profileSelector) {
  if (profileSelector) {
    return resolveProfileBySelector(profileSelector);
  }

  const open = getOpenConnections();
  if (open.length === 0) throw new Error(NOT_CONNECTED_MSG);
  if (open.length === 1) return open[0];

  const numericTabId = Number(tabId);
  const managedOwners = open.filter((c) => c.managedTabs.has(numericTabId));
  if (managedOwners.length === 1) return managedOwners[0];
  if (managedOwners.length > 1) {
    throw new Error(
      `标签页 tabId=${numericTabId} 同时存在于多个在线账号 (${formatProfilesList(managedOwners)})，请传入 profile 参数指定目标账号`
    );
  }

  const knownOwners = open.filter((c) => c.knownTabs.has(numericTabId));
  if (knownOwners.length === 1) return knownOwners[0];
  if (knownOwners.length > 1) {
    throw new Error(
      `标签页 tabId=${numericTabId} 同时存在于多个在线账号 (${formatProfilesList(knownOwners)})，请传入 profile 参数指定目标账号`
    );
  }

  await refreshAllKnownTabs(8000);
  const refreshedOwners = open.filter(
    (c) => c.managedTabs.has(numericTabId) || c.knownTabs.has(numericTabId)
  );
  if (refreshedOwners.length === 1) return refreshedOwners[0];
  if (refreshedOwners.length > 1) {
    throw new Error(
      `标签页 tabId=${numericTabId} 同时存在于多个在线账号 (${formatProfilesList(refreshedOwners)})，请传入 profile 参数指定目标账号`
    );
  }

  throw new Error(
    `未在任何在线浏览器账号中找到标签页 tabId=${numericTabId}（当前在线账号: ${formatProfilesList(open)}）`
  );
}

function resolveConnForOpenTab(url, profileSelector) {
  if (profileSelector) {
    return resolveProfileBySelector(profileSelector);
  }

  const open = getOpenConnections();
  if (open.length === 0) throw new Error(NOT_CONNECTED_MSG);
  if (open.length === 1) return open[0];

  const target = normalizeUrl(url);
  if (target) {
    const urlOwners = open.filter((c) => {
      for (const tab of c.managedTabs.values()) {
        if (normalizeUrl(tab.url) === target) return true;
      }
      return false;
    });
    if (urlOwners.length === 1) return urlOwners[0];
  }

  throw new Error(
    `当前有 ${open.length} 个浏览器账号同时在线，open_tab 请传入 profile 参数指定目标账号（名称或 profileId）。当前在线账号: ${formatProfilesList(open)}`
  );
}

async function handleOpenTab(params = {}, profileSelector = '') {
  const url = String(params.url ?? '').trim();
  if (!url) throw new Error('open_tab 需要非空 url 参数');

  const conn = resolveConnForOpenTab(url, profileSelector);
  const forceNew = params.forceNew === true || params.new_tab === true;
  const groupTitle = params.groupTitle || params.group_title || DEFAULT_GROUP_TITLE;
  const groupColor = params.groupColor || DEFAULT_GROUP_COLOR;
  const maxTabs = Number.isFinite(Number(params.maxTabs)) && Number(params.maxTabs) > 0
    ? Math.floor(Number(params.maxTabs))
    : DEFAULT_MAX_TABS;
  const dedupeMs = Number.isFinite(Number(params.dedupeMs)) && Number(params.dedupeMs) >= 0
    ? Math.floor(Number(params.dedupeMs))
    : DEFAULT_DEDUPE_MS;

  const dedupeKey = forceNew ? null : `${conn.profileId}::${normalizeUrl(url)}`;
  if (dedupeKey && inFlightOpen.has(dedupeKey)) {
    const shared = await inFlightOpen.get(dedupeKey);
    return { ...shared, deduplicated: true };
  }

  const task = (async () => {
    const data = await sendCommandToConn(
      conn,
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
    absorbOpenResult(conn, data);
    return {
      ...data,
      deduplicated: false,
      profileId: conn.profileId,
      profileName: getDisplayName(conn),
    };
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
  const profileSelector = extractProfileSelector(params);
  const forwardParams = stripRoutingParams(params);

  if (action === 'list_profiles') {
    return { profiles: serializeAllProfiles() };
  }

  if (action === 'open_tab') {
    return handleOpenTab(forwardParams, profileSelector);
  }

  if (action === 'attach_tab') {
    const tabId = Number(forwardParams.tabId);
    const conn = await resolveConnForTab(tabId, profileSelector);
    const data = await sendCommandToConn(conn, 'attach_tab', forwardParams, Math.max(timeoutMs, 45000));
    absorbOpenResult(conn, data);
    return {
      ...data,
      profileId: conn.profileId,
      profileName: getDisplayName(conn),
    };
  }

  if (action === 'query_tabs') {
    const queryTimeout = Math.min(timeoutMs, 15000);
    if (profileSelector) {
      const conn = resolveProfileBySelector(profileSelector);
      const data = await sendCommandToConn(conn, 'query_tabs', {}, queryTimeout);
      const rawTabs = Array.isArray(data?.tabs) ? data.tabs : [];
      replaceKnownTabsForConn(conn, rawTabs);
      return {
        tabs: rawTabs.map((t) => annotateTab(conn, t)),
        profiles: [serializeProfile(conn)],
      };
    }
    return refreshAllKnownTabs(queryTimeout);
  }

  if (action === 'list_tabs') {
    const listTimeout = Math.min(timeoutMs, 8000);
    const targets = profileSelector ? [resolveProfileBySelector(profileSelector)] : getOpenConnections();
    if (targets.length === 0) throw new Error(NOT_CONNECTED_MSG);

    const settled = await Promise.allSettled(
      targets.map(async (conn) => {
        const data = await sendCommandToConn(conn, 'list_tabs', {}, listTimeout);
        const remoteTabs = Array.isArray(data) ? data : data?.tabs;
        if (Array.isArray(remoteTabs)) replaceManagedTabsForConn(conn, remoteTabs);
        return {
          conn,
          tabs: Array.from(conn.managedTabs.values()).map((t) => annotateTab(conn, t)),
        };
      })
    );

    const tabs = [];
    const warnings = [];
    let succeeded = 0;
    let firstError = null;
    for (let i = 0; i < settled.length; i += 1) {
      const res = settled[i];
      const conn = targets[i];
      if (res.status === 'fulfilled') {
        succeeded += 1;
        tabs.push(...res.value.tabs);
      } else {
        if (!firstError) firstError = res.reason;
        warnings.push(`${getDisplayName(conn)} [${conn.profileId}]: ${res.reason?.message || String(res.reason)}`);
      }
    }
    if (succeeded === 0 && firstError) throw firstError;

    return {
      tabs,
      profiles: targets.map(serializeProfile),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  if (action === 'close_tab') {
    const tabId = Number(forwardParams.tabId);
    const conn = await resolveConnForTab(tabId, profileSelector);
    const data = await sendCommandToConn(conn, 'close_tab', forwardParams, timeoutMs);
    if (Number.isFinite(tabId)) {
      conn.managedTabs.delete(tabId);
      conn.knownTabs.delete(tabId);
    }
    return {
      ...data,
      profileId: conn.profileId,
      profileName: getDisplayName(conn),
    };
  }

  if (action === 'cleanup_tabs' || action === 'close_all_tabs') {
    const keepTabId = Number.isFinite(Number(forwardParams.keepTabId)) ? Number(forwardParams.keepTabId) : 0;
    const basePayload = {
      all: action === 'close_all_tabs' ? true : forwardParams.all === true,
      maxIdleMs: Number.isFinite(Number(forwardParams.maxIdleMs)) && Number(forwardParams.maxIdleMs) > 0
        ? Math.floor(Number(forwardParams.maxIdleMs))
        : DEFAULT_IDLE_TTL_MS,
      keepTabId,
    };

    if (profileSelector) {
      const conn = resolveProfileBySelector(profileSelector);
      const data = await sendCommandToConn(conn, 'cleanup_tabs', basePayload, timeoutMs);
      const closed = Array.isArray(data?.closed) ? data.closed.map(Number).filter(Number.isFinite) : [];
      for (const id of closed) {
        conn.managedTabs.delete(id);
        conn.knownTabs.delete(id);
      }
      return {
        ...data,
        closed,
        kept: Array.isArray(data?.kept) ? data.kept : [],
        profileId: conn.profileId,
        profileName: getDisplayName(conn),
      };
    }

    const open = getOpenConnections();
    if (open.length === 0) throw new Error(NOT_CONNECTED_MSG);

    // Avoid protecting a colliding tabId in unrelated profiles when keepTabId is owned by one profile
    let keepOwnerConnId = null;
    if (keepTabId > 0) {
      const owners = open.filter((c) => c.managedTabs.has(keepTabId) || c.knownTabs.has(keepTabId));
      if (owners.length === 1) keepOwnerConnId = owners[0].connId;
    }

    const settled = await Promise.allSettled(
      open.map(async (conn) => {
        const payload = {
          ...basePayload,
          keepTabId: keepOwnerConnId && keepOwnerConnId !== conn.connId ? 0 : keepTabId,
        };
        const data = await sendCommandToConn(conn, 'cleanup_tabs', payload, timeoutMs);
        const closed = Array.isArray(data?.closed) ? data.closed.map(Number).filter(Number.isFinite) : [];
        const kept = Array.isArray(data?.kept) ? data.kept.map(Number).filter(Number.isFinite) : [];
        for (const id of closed) {
          conn.managedTabs.delete(id);
          conn.knownTabs.delete(id);
        }
        return { closed, kept };
      })
    );

    const allClosed = [];
    const allKept = [];
    const warnings = [];
    let succeeded = 0;
    let firstError = null;
    for (let i = 0; i < settled.length; i += 1) {
      const res = settled[i];
      const conn = open[i];
      if (res.status === 'fulfilled') {
        succeeded += 1;
        allClosed.push(...res.value.closed);
        allKept.push(...res.value.kept);
      } else {
        if (!firstError) firstError = res.reason;
        warnings.push(`${getDisplayName(conn)} [${conn.profileId}]: ${res.reason?.message || String(res.reason)}`);
      }
    }
    if (succeeded === 0 && firstError) throw firstError;

    return {
      closed: allClosed,
      kept: allKept,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  // Default routing for tabId-scoped or single-profile actions
  let conn;
  const hasTabId = forwardParams.tabId !== undefined && forwardParams.tabId !== null && Number.isFinite(Number(forwardParams.tabId));
  if (hasTabId) {
    conn = await resolveConnForTab(Number(forwardParams.tabId), profileSelector);
  } else if (profileSelector) {
    conn = resolveProfileBySelector(profileSelector);
  } else {
    const open = getOpenConnections();
    if (open.length === 0) throw new Error(NOT_CONNECTED_MSG);
    if (open.length > 1) {
      throw new Error(
        `当前有 ${open.length} 个浏览器账号同时在线，请传入 profile 或 tabId 指定目标账号。当前在线账号: ${formatProfilesList(open)}`
      );
    }
    conn = open[0];
  }

  const data = await sendCommandToConn(conn, action, forwardParams, timeoutMs);
  if (hasTabId) {
    noteTabUsage(conn, Number(forwardParams.tabId));
  }
  return data;
}

const wss = new WebSocketServer({ port: WS_PORT, host: HOST });

wss.on('connection', (ws) => {
  nextConnSeq += 1;
  const connId = `c${nextConnSeq}`;
  const conn = {
    connId,
    ws,
    profileId: `legacy-${connId}`,
    profileName: '',
    role: 'chrome-extension',
    version: null,
    connectedAt: Date.now(),
    lastSeenAt: Date.now(),
    managedTabs: new Map(),
    knownTabs: new Map(),
  };
  connections.set(connId, conn);
  console.error(`[universal-browser-relay] Extension connected (${connId}) on ws://${HOST}:${WS_PORT}`);

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message.toString());
      conn.lastSeenAt = Date.now();

      if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }

      if (data.type === 'handshake') {
        conn.version = data.version ?? 'unknown';
        conn.role = data.role ?? 'chrome-extension';

        if (typeof data.profileId === 'string' && data.profileId.trim()) {
          conn.profileId = data.profileId.trim();
          // Only deduplicate stale sockets belonging to the exact same profileId
          for (const [otherId, other] of connections.entries()) {
            if (other !== conn && other.profileId === conn.profileId) {
              console.error(
                `[universal-browser-relay] Replacing stale connection ${otherId} for profile ${conn.profileId}`
              );
              rejectPendingForConn(otherId, 'Profile reconnected');
              connections.delete(otherId);
              try { other.ws.terminate(); } catch {}
            }
          }
        }

        conn.profileName = typeof data.profileName === 'string' ? data.profileName.trim() : '';

        if (Array.isArray(data.managedTabs)) replaceManagedTabsForConn(conn, data.managedTabs);
        else if (Array.isArray(data.tabs)) replaceManagedTabsForConn(conn, data.tabs);

        console.error(
          `[universal-browser-relay] Handshake ${getDisplayName(conn)} [${conn.profileId}] v${conn.version}, ${conn.managedTabs.size} managed tab(s)`
        );
        return;
      }

      if (data.type === 'profile_update') {
        if (typeof data.profileName === 'string') {
          conn.profileName = data.profileName.trim();
          console.error(
            `[universal-browser-relay] Profile renamed: ${getDisplayName(conn)} [${conn.profileId}]`
          );
        }
        return;
      }

      if (data.type === 'tabs_changed') {
        if (Array.isArray(data.tabs)) replaceManagedTabsForConn(conn, data.tabs);
        return;
      }

      if (data.type === 'tab_closed') {
        const closedId = Number(data.tabId);
        conn.managedTabs.delete(closedId);
        conn.knownTabs.delete(closedId);
        return;
      }

      if (data.type === 'human_takeover' || data.type === 'human_resumed') {
        console.error(
          `[universal-browser-relay] [${getDisplayName(conn)}] Tab ${data.tabId}: ${data.type}`
        );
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
    if (connections.get(connId) === conn) {
      connections.delete(connId);
      rejectPendingForConn(connId, `Chrome extension disconnected (${getDisplayName(conn)})`);
      console.error(
        `[universal-browser-relay] Extension disconnected: ${getDisplayName(conn)} [${conn.profileId}]`
      );
    }
  });

  ws.on('error', (err) => {
    console.error(`[universal-browser-relay] WebSocket client error (${connId}):`, err.message);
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
      const open = getOpenConnections();
      const activeTabs = serializeAllActiveTabs();
      return sendJson(200, {
        status: 'online',
        pid: process.pid,
        extension_connected: open.length > 0,
        extension_version: open[0]?.version ?? null,
        profiles_count: open.length,
        profiles: open.map(serializeProfile),
        ws_port: WS_PORT,
        http_port: HTTP_PORT,
        max_tabs: DEFAULT_MAX_TABS,
        active_tabs_count: activeTabs.length,
        active_tabs: activeTabs,
      });
    }

    if (action === 'profiles') {
      return sendJson(200, { success: true, profiles: serializeAllProfiles() });
    }

    if (action === 'list_tabs') {
      const profile = urlObj.searchParams.get('profile') || undefined;
      dispatchRpcAction('list_tabs', profile ? { profile } : {})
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
    `[universal-browser-relay] Listening (multi-profile v2.1.0): WS ws://${HOST}:${WS_PORT}, HTTP http://${HOST}:${HTTP_PORT}, PID=${process.pid}`
  );
});

function shutdown(code = 0) {
  for (const [, req] of pendingRequests) {
    clearTimeout(req.timer);
    req.reject(new Error('Relay daemon stopped'));
  }
  pendingRequests.clear();
  try { fs.unlinkSync(PID_FILE); } catch {}
  for (const conn of connections.values()) {
    try { conn.ws.terminate(); } catch {}
  }
  connections.clear();
  try { wss.close(); } catch {}
  try { httpServer.close(); } catch {}
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
