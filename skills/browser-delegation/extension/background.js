// AI Agent 浏览器桥接 Background Service Worker v2.0.0
const WS_URL = "ws://127.0.0.1:18999";
const EXT_VERSION = "2.0.0";
const HUD_WORLD = "ai-bridge-hud";
const HUD_BINDING = "__aiBridgeSignal";
const SESSION_KEY = "bridgeState";
const CONFIG_KEY = "bridgeConfig";
const BLOCK_RULE_ID = 1;
const FORWARDED_CDP_EVENTS = new Set([
  "Page.loadEventFired",
  "Page.frameStoppedLoading",
  "Page.lifecycleEvent",
  "Page.javascriptDialogOpening",
  "Page.navigatedWithinDocument"
]);

let socket = null;
let isConnected = false;
let reconnectTimer = null;
let heartbeatTimer = null;
let hudSourceCache = null;

const attachedTabs = new Set();
const tabStates = new Map();
const closingTabs = new Set();
const adoptingTabs = new Set();
let currentGroupId = null;
let currentGroupTitle = "🤖 AI 代操作进行中...";
let blockedDomains = [];

function log(...args) {
  console.log("[Agent Bridge v2]", ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendCdp(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(result);
      }
    });
  });
}

function attachDebugger(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

function detachDebugger(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.debugger.detach({ tabId }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch (_) {
      resolve();
    }
  });
}

function updateBadge() {
  if (isConnected) {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#10B981" });
  } else {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#6B7280" });
  }
}

async function saveSessionState() {
  const serializedStates = {};
  for (const [tabId, st] of tabStates.entries()) {
    serializedStates[String(tabId)] = st;
  }
  try {
    await chrome.storage.session.set({
      [SESSION_KEY]: {
        groupId: currentGroupId,
        groupTitle: currentGroupTitle,
        attachedTabs: Array.from(attachedTabs),
        tabStates: serializedStates
      }
    });
  } catch (e) {
    console.warn("[Agent Bridge] 保存 session 状态失败:", e);
  }
}

async function saveBlockedDomains() {
  try {
    await chrome.storage.local.set({
      [CONFIG_KEY]: { blockedDomains }
    });
  } catch (e) {
    console.warn("[Agent Bridge] 保存黑名单失败:", e);
  }
}

function normalizeDomains(domains) {
  if (!Array.isArray(domains)) return [];
  const cleaned = [];
  for (const item of domains) {
    if (typeof item !== "string") continue;
    const host = item.trim().toLowerCase().replace(/^\.+/, "");
    if (host && !cleaned.includes(host)) {
      cleaned.push(host);
    }
  }
  return cleaned;
}

function isUrlRestrictedOrBlocked(url) {
  if (!url || url === "about:blank") return null;
  const lower = url.toLowerCase();
  const restrictedPrefixes = [
    "chrome://",
    "chrome-extension://",
    "edge://",
    "devtools://",
    "view-source:"
  ];
  for (const prefix of restrictedPrefixes) {
    if (lower.startsWith(prefix)) {
      return `禁止访问受限浏览器内部页面: ${prefix}`;
    }
  }
  try {
    const parsed = new URL(url);
    if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
      return `不支持的协议: ${parsed.protocol}`;
    }
    const host = parsed.hostname.toLowerCase();
    for (const blocked of blockedDomains) {
      if (host === blocked || host.endsWith(`.${blocked}`)) {
        return `目标域名命中安全黑名单: ${blocked}`;
      }
    }
  } catch (_) {
    return `无效的 URL: ${url}`;
  }
  return null;
}

async function syncBlockedRules() {
  const tabIds = Array.from(attachedTabs);
  const addRules = [];
  if (tabIds.length > 0 && blockedDomains.length > 0) {
    addRules.push({
      id: BLOCK_RULE_ID,
      priority: 1,
      action: { type: "block" },
      condition: {
        tabIds,
        requestDomains: blockedDomains,
        resourceTypes: ["main_frame", "sub_frame"]
      }
    });
  }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [BLOCK_RULE_ID],
      addRules
    });
  } catch (e) {
    console.warn("[Agent Bridge] 同步 DNR 黑名单规则失败:", e);
  }
}

async function reconcileState() {
  try {
    const localData = await chrome.storage.local.get(CONFIG_KEY);
    blockedDomains = normalizeDomains(localData?.[CONFIG_KEY]?.blockedDomains);
  } catch (_) {
    blockedDomains = [];
  }

  try {
    const sessData = await chrome.storage.session.get(SESSION_KEY);
    const saved = sessData?.[SESSION_KEY];
    if (saved) {
      currentGroupId = typeof saved.groupId === "number" ? saved.groupId : null;
      currentGroupTitle = saved.groupTitle || currentGroupTitle;
      const savedStates = saved.tabStates || {};
      const targets = await new Promise((resolve) => {
        chrome.debugger.getTargets((list) => resolve(list || []));
      });
      const liveAttached = new Set(
        targets.filter((t) => t.attached && typeof t.tabId === "number").map((t) => t.tabId)
      );
      for (const tabId of saved.attachedTabs || []) {
        if (liveAttached.has(tabId)) {
          attachedTabs.add(tabId);
          tabStates.set(tabId, savedStates[String(tabId)] || {
            autoDialog: "dismiss",
            hud: true,
            hudText: "🤖 AI 操作中…",
            paused: false,
            hudScriptId: null
          });
        }
      }
    }
    if (currentGroupId !== null) {
      try {
        await chrome.tabGroups.get(currentGroupId);
      } catch (_) {
        currentGroupId = null;
      }
    }
  } catch (e) {
    console.warn("[Agent Bridge] 状态恢复失败:", e);
  }

  await saveSessionState();
  await syncBlockedRules();
  updateBadge();
}

const stateReady = reconcileState();

async function getHudSource() {
  if (!hudSourceCache) {
    const resp = await fetch(chrome.runtime.getURL("hud.js"));
    hudSourceCache = await resp.text();
  }
  return hudSourceCache;
}

async function getTopFrameId(tabId) {
  const tree = await sendCdp(tabId, "Page.getFrameTree");
  return tree?.frameTree?.frame?.id || null;
}

async function evalInHudWorld(tabId, expression) {
  const frameId = await getTopFrameId(tabId);
  if (!frameId) return null;
  const world = await sendCdp(tabId, "Page.createIsolatedWorld", {
    frameId,
    worldName: HUD_WORLD
  });
  if (!world?.executionContextId) return null;
  const res = await sendCdp(tabId, "Runtime.evaluate", {
    contextId: world.executionContextId,
    expression,
    returnByValue: true
  });
  return res?.result?.value;
}

async function injectHud(tabId, hudState = { mode: "working", text: "🤖 AI 操作中…", reason: "" }) {
  const st = tabStates.get(tabId);
  if (!st || st.hud === false) return;
  try {
    const src = await getHudSource();
    const stateJson = JSON.stringify(hudState);
    const fullScript = `${src}\nglobalThis.__aiBridgeHud?.setState(${stateJson});`;

    await sendCdp(tabId, "Runtime.addBinding", {
      name: HUD_BINDING,
      executionContextName: HUD_WORLD
    }).catch(() => {});

    if (st.hudScriptId) {
      await sendCdp(tabId, "Page.removeScriptToEvaluateOnNewDocument", {
        identifier: st.hudScriptId
      }).catch(() => {});
      st.hudScriptId = null;
    }

    let addRes = null;
    try {
      addRes = await sendCdp(tabId, "Page.addScriptToEvaluateOnNewDocument", {
        source: fullScript,
        worldName: HUD_WORLD,
        runImmediately: true
      });
    } catch (_) {
      addRes = await sendCdp(tabId, "Page.addScriptToEvaluateOnNewDocument", {
        source: fullScript,
        worldName: HUD_WORLD
      }).catch(() => null);
    }
    if (addRes?.identifier) {
      st.hudScriptId = addRes.identifier;
      await saveSessionState();
    }

    await evalInHudWorld(tabId, fullScript).catch(() => {});
  } catch (e) {
    console.warn("[Agent Bridge] 注入 HUD 失败:", e);
  }
}

async function updateHud(tabId, hudState) {
  const st = tabStates.get(tabId);
  if (!st || st.hud === false) return;
  try {
    const applied = await evalInHudWorld(
      tabId,
      `Boolean(globalThis.__aiBridgeHud?.setState(${JSON.stringify(hudState)}))`
    );
    if (!applied) {
      await injectHud(tabId, hudState);
    }
  } catch (_) {
    await injectHud(tabId, hudState).catch(() => {});
  }
}

async function removeHud(tabId) {
  const st = tabStates.get(tabId);
  if (st?.hudScriptId) {
    await sendCdp(tabId, "Page.removeScriptToEvaluateOnNewDocument", {
      identifier: st.hudScriptId
    }).catch(() => {});
    st.hudScriptId = null;
  }
  await evalInHudWorld(tabId, `globalThis.__aiBridgeHud?.dispose?.()`).catch(() => {});
}

async function ensureTabInGroup(tabId, groupName = currentGroupTitle) {
  const tab = await chrome.tabs.get(tabId);
  let targetGroupId = null;

  if (currentGroupId !== null) {
    try {
      const grp = await chrome.tabGroups.get(currentGroupId);
      if (grp && grp.windowId === tab.windowId) {
        targetGroupId = currentGroupId;
      }
    } catch (_) {
      currentGroupId = null;
    }
  }

  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const opts = targetGroupId !== null
        ? { groupId: targetGroupId, tabIds: [tabId] }
        : { tabIds: [tabId] };
      const gid = await chrome.tabs.group(opts);
      currentGroupId = gid;
      currentGroupTitle = groupName || currentGroupTitle;
      if (targetGroupId === null) {
        await chrome.tabGroups.update(gid, {
          title: currentGroupTitle,
          color: "purple"
        }).catch(() => {});
      }
      await saveSessionState();
      return gid;
    } catch (e) {
      const msg = e?.message || "";
      if (/cannot be edited right now|dragging/i.test(msg) && attempt < 6) {
        await sleep(150 * attempt);
        continue;
      }
      console.warn("[Agent Bridge] 设置标签组失败:", e);
      return null;
    }
  }
  return null;
}

async function attachTab(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  const blockErr = isUrlRestrictedOrBlocked(tab.pendingUrl || tab.url);
  if (blockErr) {
    throw new Error(blockErr);
  }

  if (!attachedTabs.has(tabId)) {
    try {
      await attachDebugger(tabId);
    } catch (e) {
      const msg = e?.message || "";
      if (!/another debugger is already attached/i.test(msg)) {
        throw e;
      }
    }
  }

  attachedTabs.add(tabId);
  const st = {
    autoDialog: options.autoDialog || "dismiss",
    hud: options.hud !== false,
    hudText: options.hudText || "🤖 AI 操作中…",
    paused: false,
    hudScriptId: tabStates.get(tabId)?.hudScriptId || null
  };
  tabStates.set(tabId, st);

  await sendCdp(tabId, "Page.enable");
  await sendCdp(tabId, "Runtime.enable");
  await sendCdp(tabId, "DOM.enable");
  await sendCdp(tabId, "Accessibility.enable").catch(() => {});
  await sendCdp(tabId, "Page.setLifecycleEventsEnabled", { enabled: true }).catch(() => {});
  await sendCdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  await sendCdp(tabId, "WebAuthn.enable", { enableUI: false }).catch(() => {});
  await sendCdp(tabId, "Runtime.addBinding", {
    name: HUD_BINDING,
    executionContextName: HUD_WORLD
  }).catch(() => {});

  if (st.hud) {
    await injectHud(tabId, { mode: "working", text: st.hudText, reason: "" });
  }

  await saveSessionState();
  await syncBlockedRules();
  updateBadge();
}

async function cleanupTabState(tabId) {
  attachedTabs.delete(tabId);
  tabStates.delete(tabId);
  await saveSessionState();
  await syncBlockedRules();
  updateBadge();
}

async function detachTabCleanly(tabId) {
  closingTabs.add(tabId);
  try {
    if (attachedTabs.has(tabId)) {
      await removeHud(tabId);
      await detachDebugger(tabId);
    }
    await cleanupTabState(tabId);
  } finally {
    setTimeout(() => closingTabs.delete(tabId), 500);
  }
}

async function cleanupAllDebugger(reason = null) {
  const ids = Array.from(attachedTabs);
  for (const tabId of ids) {
    await detachTabCleanly(tabId);
    if (reason) {
      sendToAgent({ type: "stopped_by_user", tabId, reason });
    }
  }
}

function sendToAgent(data) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(data));
  }
}

function connectWebSocket() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    socket = new WebSocket(WS_URL);

    socket.onopen = () => {
      isConnected = true;
      log("已连接到本地 AI Agent 服务端");
      updateBadge();
      if (reconnectTimer) {
        clearInterval(reconnectTimer);
        reconnectTimer = null;
      }
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "ping" }));
        }
      }, 15000);
      sendToAgent({
        type: "hello",
        data: {
          version: EXT_VERSION,
          agent: "ChromeBridge",
          extensionId: chrome.runtime.id
        }
      });
    };

    socket.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        await handleAgentMessage(msg);
      } catch (err) {
        console.error("[Agent Bridge] 处理消息失败:", err);
      }
    };

    socket.onclose = () => {
      isConnected = false;
      log("连接断开，等待重连...");
      updateBadge();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      cleanupAllDebugger();
      scheduleReconnect();
    };

    socket.onerror = () => {
      if (socket) socket.close();
    };
  } catch (_) {
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (!reconnectTimer) {
    reconnectTimer = setInterval(() => {
      connectWebSocket();
    }, 3000);
  }
}

async function adoptNewTab(tabId, openerTabId, url = "") {
  if (!attachedTabs.has(openerTabId)) return;
  if (attachedTabs.has(tabId) || adoptingTabs.has(tabId) || closingTabs.has(tabId)) return;
  adoptingTabs.add(tabId);
  try {
    await stateReady;
    const blockErr = isUrlRestrictedOrBlocked(url);
    if (blockErr) {
      sendToAgent({ type: "tab_blocked", tabId, openerTabId, url, reason: blockErr });
      return;
    }
    const openerState = tabStates.get(openerTabId);
    await ensureTabInGroup(tabId, currentGroupTitle);
    await attachTab(tabId, {
      autoDialog: openerState?.autoDialog || "dismiss",
      hud: openerState?.hud !== false,
      hudText: openerState?.hudText || "🤖 AI 操作中…"
    });
    sendToAgent({ type: "tab_opened", tabId, openerTabId, url });
  } catch (e) {
    console.warn("[Agent Bridge] 自动收编弹窗失败:", e);
  } finally {
    setTimeout(() => adoptingTabs.delete(tabId), 1000);
  }
}

function formatDownloadItem(item) {
  if (!item) return null;
  return {
    id: item.id,
    url: item.finalUrl || item.url || "",
    filename: item.filename || "",
    state: item.state || "",
    error: item.error || null,
    totalBytes: item.totalBytes ?? -1,
    bytesReceived: item.bytesReceived ?? 0,
    mime: item.mime || ""
  };
}

// ----------------- Chrome 事件监听 -----------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await stateReady;
    const action = msg?.action;
    if (action === "reconnect") {
      connectWebSocket();
      sendResponse({ ok: true, connected: isConnected });
    } else if (action === "get_status") {
      sendResponse({
        ok: true,
        connected: isConnected,
        version: EXT_VERSION,
        attachedCount: attachedTabs.size,
        blockedCount: blockedDomains.length
      });
    } else if (action === "stop_all") {
      await cleanupAllDebugger("stopped_by_user");
      sendResponse({ ok: true, attachedCount: attachedTabs.size });
    } else {
      sendResponse({ ok: false, error: "unknown_action" });
    }
  })();
  return true;
});

chrome.webNavigation?.onCreatedNavigationTarget?.addListener((details) => {
  if (typeof details.tabId === "number" && typeof details.sourceTabId === "number") {
    adoptNewTab(details.tabId, details.sourceTabId, details.url || "");
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab.id === "number" && typeof tab.openerTabId === "number") {
    adoptNewTab(tab.id, tab.openerTabId, tab.pendingUrl || tab.url || "");
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!attachedTabs.has(tabId) || closingTabs.has(tabId)) return;
  if (changeInfo.groupId !== undefined && currentGroupId !== null && changeInfo.groupId !== currentGroupId) {
    setTimeout(async () => {
      if (!attachedTabs.has(tabId) || closingTabs.has(tabId)) return;
      try {
        const tab = await chrome.tabs.get(tabId);
        if (currentGroupId !== null && tab.groupId !== currentGroupId) {
          await detachTabCleanly(tabId);
          sendToAgent({ type: "tab_dragged_out", tabId, reason: "dragged_out" });
        }
      } catch (_) {}
    }, 150);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (!attachedTabs.has(tabId)) return;
  await cleanupTabState(tabId);
  if (!closingTabs.has(tabId)) {
    sendToAgent({ type: "tab_closed", tabId });
  }
});

chrome.tabGroups?.onRemoved?.addListener(async (group) => {
  if (group.id === currentGroupId) {
    currentGroupId = null;
    await saveSessionState();
  }
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;
  const wasClosing = closingTabs.has(tabId);
  await cleanupTabState(tabId);
  if (!wasClosing) {
    sendToAgent({
      type: "debugger_detached",
      tabId,
      reason: reason || "detached"
    });
  }
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;

  if (method === "Page.javascriptDialogOpening") {
    const st = tabStates.get(tabId);
    if (st && st.autoDialog !== "manual") {
      const accept = params?.type === "beforeunload" ? true : st.autoDialog === "accept";
      sendCdp(tabId, "Page.handleJavaScriptDialog", {
        accept,
        promptText: ""
      }).catch(() => {});
    }
  }

  if (method === "Runtime.bindingCalled" && params?.name === HUD_BINDING) {
    try {
      const payload = JSON.parse(params.payload || "{}");
      const st = tabStates.get(tabId);
      if (payload.type === "pause_requested") {
        if (st) st.paused = true;
        await saveSessionState();
        await sendCdp(tabId, "Input.setIgnoreInputEvents", { ignore: false }).catch(() => {});
        await updateHud(tabId, { mode: "paused", text: "已暂停 · 人工接管中", reason: "" });
        sendToAgent({ type: "human_takeover", tabId, source: "hud_or_esc" });
      } else if (payload.type === "resume_requested") {
        if (st) st.paused = false;
        await saveSessionState();
        await updateHud(tabId, { mode: "working", text: st?.hudText || "🤖 AI 操作中…", reason: "" });
        sendToAgent({ type: "human_resumed", tabId });
      }
    } catch (_) {}
    return;
  }

  if (FORWARDED_CDP_EVENTS.has(method)) {
    sendToAgent({
      type: "cdp_event",
      tabId,
      method,
      params
    });
  }
});

chrome.downloads?.onCreated?.addListener((item) => {
  sendToAgent({
    type: "download_event",
    phase: "created",
    download: formatDownloadItem(item)
  });
});

chrome.downloads?.onChanged?.addListener(async (delta) => {
  if (!delta || (!delta.state && !delta.filename && !delta.error)) return;
  try {
    const items = await chrome.downloads.search({ id: delta.id });
    if (items && items[0]) {
      sendToAgent({
        type: "download_event",
        phase: "changed",
        download: formatDownloadItem(items[0])
      });
    }
  } catch (_) {}
});

// ----------------- 来自 Python 服务端的指令分发 -----------------

async function handleAgentMessage(msg) {
  await stateReady;
  const { id, action } = msg;

  try {
    switch (action) {
      case "ping": {
        sendToAgent({ id, success: true, pong: true, version: EXT_VERSION });
        break;
      }

      case "open_tab": {
        const {
          url = "about:blank",
          active = false,
          group_name = "🤖 AI 代操作进行中...",
          auto_dialog = "dismiss",
          hud = true,
          hud_text = "🤖 AI 操作中…"
        } = msg;

        const blockErr = isUrlRestrictedOrBlocked(url);
        if (blockErr) {
          sendToAgent({ id, success: false, code: "blocked_url", error: blockErr });
          break;
        }

        const tab = await chrome.tabs.create({ url, active: Boolean(active) });
        const tabId = tab.id;
        await ensureTabInGroup(tabId, group_name);
        await attachTab(tabId, { autoDialog: auto_dialog, hud: hud !== false, hudText: hud_text });
        sendToAgent({ id, success: true, tabId, groupId: currentGroupId });
        break;
      }

      case "attach_tab": {
        const {
          tabId,
          group_name = currentGroupTitle,
          auto_dialog = "dismiss",
          hud = true,
          hud_text = "🤖 AI 操作中…"
        } = msg;
        await ensureTabInGroup(tabId, group_name);
        await attachTab(tabId, { autoDialog: auto_dialog, hud: hud !== false, hudText: hud_text });
        sendToAgent({ id, success: true, tabId, groupId: currentGroupId });
        break;
      }

      case "list_tabs": {
        const tabs = [];
        for (const tabId of attachedTabs) {
          try {
            const t = await chrome.tabs.get(tabId);
            const st = tabStates.get(tabId) || {};
            tabs.push({
              tabId,
              url: t.url || "",
              title: t.title || "",
              active: Boolean(t.active),
              groupId: t.groupId,
              paused: Boolean(st.paused)
            });
          } catch (_) {}
        }
        sendToAgent({ id, success: true, tabs });
        break;
      }

      case "activate_tab": {
        const { tabId, focus_window = true } = msg;
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (focus_window && tab?.windowId != null) {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }
        sendToAgent({ id, success: true });
        break;
      }

      case "detach_tab": {
        const { tabId } = msg;
        await detachTabCleanly(tabId);
        sendToAgent({ id, success: true });
        break;
      }

      case "close_tab": {
        const { tabId } = msg;
        closingTabs.add(tabId);
        try {
          if (attachedTabs.has(tabId)) {
            await removeHud(tabId);
            await detachDebugger(tabId);
          }
          await cleanupTabState(tabId);
          await chrome.tabs.remove(tabId).catch(() => {});
        } finally {
          setTimeout(() => closingTabs.delete(tabId), 500);
        }
        sendToAgent({ id, success: true });
        break;
      }

      case "stop_all": {
        await cleanupAllDebugger("stopped_by_user");
        sendToAgent({ id, success: true });
        break;
      }

      case "cdp": {
        const { tabId, method, params = {} } = msg;
        if (method === "Page.navigate" && params?.url) {
          const blockErr = isUrlRestrictedOrBlocked(params.url);
          if (blockErr) {
            sendToAgent({ id, success: false, code: "blocked_url", error: blockErr });
            break;
          }
        }
        const result = await sendCdp(tabId, method, params);
        sendToAgent({ id, success: true, result });
        break;
      }

      case "evaluate": {
        const { tabId, script } = msg;
        const result = await sendCdp(tabId, "Runtime.evaluate", {
          expression: script,
          returnByValue: true,
          awaitPromise: true
        });
        if (result?.exceptionDetails) {
          const ex = result.exceptionDetails;
          const errText = ex.exception?.description || ex.text || "Script evaluation error";
          sendToAgent({ id, success: false, error: errText, details: result });
        } else {
          const val = result && result.result ? result.result.value : null;
          sendToAgent({ id, success: true, value: val, details: result });
        }
        break;
      }

      case "set_hud": {
        const { tabId, mode = "working", text, reason = "", ignore_input } = msg;
        const st = tabStates.get(tabId);
        if (st) {
          if (mode === "paused") st.paused = true;
          else if (mode === "working") st.paused = false;
          if (text && mode === "working") st.hudText = text;
          await saveSessionState();
        }
        if (typeof ignore_input === "boolean") {
          await sendCdp(tabId, "Input.setIgnoreInputEvents", { ignore: ignore_input }).catch(() => {});
        }
        await updateHud(tabId, {
          mode,
          text: text || (mode === "paused" ? "等待人工操作" : st?.hudText || "🤖 AI 操作中…"),
          reason: reason || ""
        });
        sendToAgent({ id, success: true });
        break;
      }

      case "set_blocked_domains": {
        blockedDomains = normalizeDomains(msg.domains);
        await saveBlockedDomains();
        await syncBlockedRules();
        sendToAgent({ id, success: true, blockedDomains });
        break;
      }

      case "get_cookies": {
        const { tabId, url } = msg;
        const targetTabId = typeof tabId === "number" && attachedTabs.has(tabId)
          ? tabId
          : Array.from(attachedTabs)[0];
        if (typeof targetTabId !== "number") {
          sendToAgent({
            id,
            success: false,
            code: "no_attached_tab",
            error: "需要至少一个已附加标签页才能通过 CDP 读取 Cookie"
          });
          break;
        }
        const params = url ? { urls: [url] } : {};
        const result = await sendCdp(targetTabId, "Network.getCookies", params);
        sendToAgent({ id, success: true, cookies: result?.cookies || [] });
        break;
      }

      default:
        sendToAgent({ id, success: false, error: `未知操作: ${action}` });
    }
  } catch (err) {
    sendToAgent({ id, success: false, error: err?.message || String(err) });
  }
}

// Chrome MV3 自动保活机制
chrome.alarms?.create("keepAlive", { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === "keepAlive") {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    } else {
      socket.send(JSON.stringify({ type: "ping" }));
    }
  }
});

stateReady.then(() => {
  connectWebSocket();
});

chrome.runtime.onInstalled.addListener(() => {
  stateReady.then(() => connectWebSocket());
});
