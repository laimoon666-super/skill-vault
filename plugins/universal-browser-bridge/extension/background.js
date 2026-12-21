/**
 * DSH Browser Agent Bridge - Manifest V3 Background Service Worker
 *
 * Implements the architecture defined in BROWSER-DELEGATION-GUIDE.md:
 * - Local WebSocket bridge to AI Agent (127.0.0.1:18999)
 * - Strict visual & physical isolation (Purple Tab Group + HUD status bar)
 * - Chrome DevTools Protocol (CDP) debugging via chrome.debugger
 * - Controlled input penetration (React/Vue synthetic event bypass)
 * - Complete lifecycle management (Debugger detach + tab close cleanup)
 *
 * v1.1.0 修复“每次 open_tab 都新建标签页 / 每次新建紫色分组”的失控问题：
 * - 登记表持久化到 chrome.storage.session，Service Worker 重启后可恢复，不再产生孤儿页
 * - open_tab 默认复用：同 URL 去重 → 单页复用 → 多页才新建；只有 forceNew 才强制新建
 * - 同窗口内所有 AI 标签页只归属唯一紫色分组（consolidateGroups 自动合并历史遗留分组）
 * - 数量硬上限 enforceCap + 30 分钟空闲回收（bridge_keepalive 巡检，跳过正在执行命令的页）
 * - 新增 cleanup_tabs / close_all_tabs；list_tabs 返回带 lastUsedAt 的实时数据
 */

// -------------------------------------------------------------
// CONSTANTS
// -------------------------------------------------------------

const DEFAULT_WS_URL = "ws://127.0.0.1:18999";
const EXTENSION_VERSION = "2.1.0";
const HUD_WORLD = "__ubb_hud_world";
const HUD_BINDING = "__ubbHudSignal";
const HEARTBEAT_INTERVAL_MS = 15000;
const RECONNECT_DELAY_MIN_MS = 1000;
const RECONNECT_DELAY_MAX_MS = 10000;

const GROUP_TITLE = "🤖 AI 代操作进行中 (请勿手动干扰)";
const GROUP_COLOR = "purple";
const REGISTRY_KEY = "dsh.aiTabs";              // chrome.storage.session 里的登记表键名
const DEFAULT_MAX_TABS = 3;                     // AI 标签页数量硬上限
const DEFAULT_DEDUPE_MS = 10000;                // 同 URL 去重时间窗（10 秒）
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;         // 空闲回收阈值（30 分钟）
const ADOPTED_GRACE_MS = 5 * 60 * 1000;         // 收养来的历史页：lastUsedAt=0，给 5 分钟宽限再参与空闲回收
const TABS_CHANGED_DEBOUNCE_MS = 400;           // tabs_changed 通知去抖间隔

// -------------------------------------------------------------
// RUNTIME STATE
// -------------------------------------------------------------

let socket = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let currentReconnectDelay = RECONNECT_DELAY_MIN_MS;
let isExplicitlyDisconnected = false;

// Track AI-managed tabs: Map<tabId, { tabId, groupId, windowId, url, createdAt, lastUsedAt } >
const managedTabs = new Map();

// 正在执行命令的标签页集合：空闲巡检 / 超限回收时必须跳过，避免误关进行中的页
const inFlightTabIds = new Set();

// CDP debugger 附着状态、每页运行态（虚拟光标/暂停态/元素引用映射）与文件选择器等待器
const attachedTabs = new Set();
const tabStates = new Map();
const fileChooserWaiters = new Map();
let hudSourceCache = null;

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

function getTabState(tabId) {
  let st = tabStates.get(tabId);
  if (!st) {
    st = {
      paused: false,
      hudText: "🤖 AI 操作中…",
      hudScriptId: null,
      cursor: { x: 640, y: 360 },
      refMap: new Map(),
      lastNavTs: 0,
      loading: false
    };
    tabStates.set(tabId, st);
  }
  return st;
}

// 登记表是否已从 chrome.storage.session 恢复（每个 SW 生命周期只需一次）
let registryLoaded = false;
let restorePromise = null;
let tabsChangedTimer = null;

// 配置缓存（init 时从 chrome.storage.local 读取，命令参数可覆盖）
const config = {
  wsUrl: DEFAULT_WS_URL,
  groupTitle: GROUP_TITLE,
  groupColor: GROUP_COLOR,
  maxTabs: DEFAULT_MAX_TABS,
  profileId: "",
  profileName: ""
};

function generateProfileId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return "prof_" + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }
  return "prof_" + Math.random().toString(16).slice(2, 10).padEnd(8, "0");
}

async function ensureProfileIdentity() {
  const cfg = await chrome.storage.local.get(["profileId", "profileName"]);
  let profileId = String(cfg.profileId || "").trim();
  const profileName = String(cfg.profileName || "").trim();
  if (!profileId) {
    profileId = generateProfileId();
    await chrome.storage.local.set({ profileId });
  }
  config.profileId = profileId;
  config.profileName = profileName;
  return { profileId: config.profileId, profileName: config.profileName };
}

/**
 * Initialize connection settings and connect
 */
async function init() {
  try {
    const cfg = await chrome.storage.local.get(["wsUrl", "autoConnect", "groupTitle", "groupColor", "maxTabs"]);
    config.wsUrl = cfg.wsUrl || DEFAULT_WS_URL;
    config.groupTitle = cfg.groupTitle || GROUP_TITLE;
    config.groupColor = cfg.groupColor || GROUP_COLOR;
    const cap = Number(cfg.maxTabs);
    config.maxTabs = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_TABS;
    await chrome.storage.local.set({ wsUrl: config.wsUrl, connectionState: "disconnected" });
    await ensureProfileIdentity();
  } catch (e) {
    console.warn("[Bridge] 读取配置失败，回退默认值:", e);
  }

  // 启动即：恢复登记表 → 收养历史孤儿页 → 合并紫色分组 → 数量上限收敛
  // （restoreRegistry 内部已包含 reconcileAiTabs，幂等）
  try {
    await restoreRegistry();
  } catch (e) {
    console.warn("[Bridge] 启动恢复登记表失败:", e);
  }
  // 再做一次空闲回收（30 分钟未用的历史页）
  maintenanceTick().catch(() => {});

  // Set up keepalive alarm to keep service worker alive or wake it up
  try {
    chrome.alarms.create("bridge_keepalive", { periodInMinutes: 0.5 });
  } catch (e) {
    console.warn("[Bridge] 创建巡检闹钟失败:", e);
  }

  connect(config.wsUrl);
}

/**
 * Connect to Local WebSocket Bridge
 */
function connect(wsUrl) {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  isExplicitlyDisconnected = false;
  updateStatus("connecting");

  try {
    socket = new WebSocket(wsUrl);

    socket.onopen = async () => {
      console.log("[Bridge] Connected to AI Agent at", wsUrl);
      currentReconnectDelay = RECONNECT_DELAY_MIN_MS;
      updateStatus("connected");
      startHeartbeat();

      // 连上先把登记表恢复好，handshake 里报的就是恢复后的真实列表
      try {
        await restoreRegistry();
      } catch (_) {}

      // Send initial hello/handshake with current managed tabs
      try {
        await ensureProfileIdentity();
      } catch (_) {}
      send({
        type: "handshake",
        role: "chrome-extension",
        version: EXTENSION_VERSION,
        profileId: config.profileId,
        profileName: config.profileName,
        managedTabs: listTabsSnapshot()
      });

      // 握手后做一次维护：合并历史分组 + 空闲回收
      maintenanceTick().catch(() => {});
    };

    socket.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "pong") {
          return;
        }
        if (msg.type === "ping") {
          send({ type: "pong" });
          return;
        }

        // Handle RPC Command from AI Agent
        if (msg.action) {
          handleAgentCommand(msg);
        }
      } catch (err) {
        console.error("[Bridge] Error parsing message:", err);
      }
    };

    socket.onclose = (event) => {
      console.log("[Bridge] WebSocket closed:", event.code, event.reason);
      cleanupSocket();
      updateStatus("disconnected");
      scheduleReconnect(wsUrl);
    };

    socket.onerror = (err) => {
      console.warn("[Bridge] WebSocket error:", err);
      cleanupSocket();
      updateStatus("disconnected");
      scheduleReconnect(wsUrl);
    };
  } catch (err) {
    console.error("[Bridge] Connection attempt failed:", err);
    cleanupSocket();
    updateStatus("disconnected");
    scheduleReconnect(wsUrl);
  }
}

function cleanupSocket() {
  stopHeartbeat();
  if (socket) {
    try {
      socket.close();
    } catch (_) {}
    socket = null;
  }
}

function scheduleReconnect(wsUrl) {
  if (isExplicitlyDisconnected || reconnectTimer) return;

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    currentReconnectDelay = Math.min(currentReconnectDelay * 1.5, RECONNECT_DELAY_MAX_MS);
    connect(wsUrl);
  }, currentReconnectDelay);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function send(payload) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

async function updateStatus(status) {
  try {
    await chrome.storage.local.set({
      connectionState: status,
      activeTabsCount: managedTabs.size,
      lastActive: Date.now()
    });
  } catch (e) {
    console.warn("[Bridge] 写入连接状态失败:", e);
  }
}

/**
 * Handle incoming command from AI Agent
 */
async function handleAgentCommand(msg) {
  const { id, action, params = {} } = msg;

  const replySuccess = (data) => {
    send({ id, success: true, data });
  };

  const replyError = (error) => {
    console.error(`[Bridge] Action '${action}' failed:`, error);
    send({ id, success: false, error: String(error.message || error) });
  };

  // 命令执行期间锁定该 tabId，巡检不得回收
  const pinnedTabIds = [];
  if (typeof params.tabId === "number") {
    markInFlight(params.tabId);
    pinnedTabIds.push(params.tabId);
  }

  try {
    // 每条命令前恢复并校验登记表（storage.session 持久化 + 孤儿页收养）
    await restoreRegistry();

    switch (action) {
      case "open_tab": {
        const result = await actionOpenTab(params);
        replySuccess(result);
        break;
      }

      case "navigate": {
        const result = await actionNavigate(params);
        replySuccess(result);
        break;
      }

      case "click": {
        const result = await actionClick(params);
        replySuccess(result);
        break;
      }

      case "type": {
        const result = await actionType(params);
        replySuccess(result);
        break;
      }

      case "date_pick": {
        const result = await actionDatePicker(params);
        replySuccess(result);
        break;
      }

      case "select_option": {
        const result = await actionSelectOption(params);
        replySuccess(result);
        break;
      }

      case "evaluate": {
        const result = await actionEvaluate(params);
        replySuccess(result);
        break;
      }

      case "get_content": {
        const result = await actionGetContent(params);
        replySuccess(result);
        break;
      }

      case "screenshot": {
        const result = await actionScreenshot(params);
        replySuccess(result);
        break;
      }

      case "set_hud": {
        const result = await actionSetHud(params);
        replySuccess(result);
        break;
      }

      case "detach_tab": {
        const result = await actionDetachTab(params);
        replySuccess(result);
        break;
      }

      case "close_tab": {
        const result = await actionCloseTab(params);
        replySuccess(result);
        break;
      }

      case "list_tabs": {
        replySuccess({ tabs: listTabsSnapshot() });
        break;
      }

      case "cleanup_tabs": {
        const result = await actionCleanupTabs(params);
        replySuccess(result);
        break;
      }

      case "close_all_tabs": {
        const result = await actionCleanupTabs({ ...params, all: true });
        replySuccess(result);
        break;
      }

      case "cdp": {
        const result = await actionRawCDP(params);
        replySuccess(result);
        break;
      }

      case "act": {
        const result = await actionAct(params);
        replySuccess(result);
        break;
      }

      case "observe": {
        const result = await actionObserve(params.tabId, params);
        replySuccess(result);
        break;
      }

      case "query_tabs": {
        const result = await actionQueryTabs();
        replySuccess(result);
        break;
      }

      case "attach_tab": {
        const result = await actionAttachTab(params);
        replySuccess(result);
        break;
      }

      case "upload": {
        const result = await actionUpload(params);
        replySuccess(result);
        break;
      }

      case "wait_download": {
        const result = await actionWaitDownload(params);
        replySuccess(result);
        break;
      }

      case "fetch_media": {
        const result = await actionFetchMedia(params);
        replySuccess(result);
        break;
      }

      default:
        replyError(new Error(`Unknown action: ${action}`));
    }
  } catch (err) {
    replyError(err);
  } finally {
    for (const tabId of pinnedTabIds) {
      unmarkInFlight(tabId);
    }
  }
}

// -------------------------------------------------------------
// AI TAB REGISTRY (chrome.storage.session 持久化 + 存活校验)
// -------------------------------------------------------------

/**
 * 登记表快照（对外契约字段，顺序稳定；不要随意增删字段）
 */
function listTabsSnapshot() {
  const now = Date.now();
  return Array.from(managedTabs.values()).map((rec) => ({
    tabId: rec.tabId,
    groupId: rec.groupId,
    windowId: rec.windowId,
    url: rec.url || "",
    createdAt: rec.createdAt || now,
    // 保留 0：收养来的历史页 lastUsedAt=0，表示“最久未用 / 优先淘汰”
    lastUsedAt: typeof rec.lastUsedAt === "number" && Number.isFinite(rec.lastUsedAt) ? rec.lastUsedAt : rec.createdAt || now
  }));
}

/**
 * URL 归一化：忽略锚点差异，用于“同 URL 去重”判定
 */
function normalizeUrl(rawUrl) {
  if (!rawUrl) return "";
  const text = String(rawUrl).trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    parsed.hash = "";
    return parsed.toString();
  } catch (_) {
    return text;
  }
}

/**
 * 从 chrome.storage.session 读回上一次的登记表
 */
async function loadRegistryFromStorage() {
  let changed = false;
  try {
    const bag = await chrome.storage.session.get([REGISTRY_KEY]);
    const list = bag && Array.isArray(bag[REGISTRY_KEY]) ? bag[REGISTRY_KEY] : [];
    for (const item of list) {
      if (!item) continue;
      const tabId = Number(item.tabId);
      if (!Number.isInteger(tabId) || tabId <= 0 || managedTabs.has(tabId)) continue;
      const createdAt = Number(item.createdAt) || Date.now();
      managedTabs.set(tabId, {
        tabId,
        groupId: typeof item.groupId === "number" ? item.groupId : null,
        windowId: typeof item.windowId === "number" ? item.windowId : null,
        url: typeof item.url === "string" ? item.url : "",
        createdAt,
        // 注意：收养来的历史页 lastUsedAt 就是 0，必须原样保留（0 表示“优先淘汰”）
        lastUsedAt:
          typeof item.lastUsedAt === "number" && Number.isFinite(item.lastUsedAt)
            ? item.lastUsedAt
            : createdAt
      });
      changed = true;
    }
  } catch (e) {
    // storage.session 在极少数上下文不可用，退化为纯内存登记表
    console.warn("[Bridge] 读取登记表失败（session 存储不可用？）:", e);
  }
  return changed;
}

/**
 * 收养历史遗留/孤儿标签页（SW 重启、扩展重载、storage.session 被清空后）：
 * 1. 按 AI 分组标题（含自定义标题）查所有窗口下的历史紫色分组；
 * 2. 把其中所有标签页写进登记表，createdAt=now、lastUsedAt=0（便于被 cap/空闲回收优先淘汰）；
 * 3. 幂等：已在登记表里的标签页跳过。
 * @returns 新收养的标签页数量
 */
async function adoptExistingAiTabs() {
  let adopted = 0;
  try {
    // 按标题精确查询（契约要求），同时兼容默认标题与自定义标题
    const titles = Array.from(new Set([GROUP_TITLE, aiGroupTitle()]));
    const groupMap = new Map();
    for (const title of titles) {
      let groups = [];
      try {
        groups = await chrome.tabGroups.query({ title });
      } catch (e) {
        console.warn("[Bridge] 按标题查询 AI 分组失败:", e);
        groups = [];
      }
      for (const group of groups || []) {
        if (group && typeof group.id === "number" && !groupMap.has(group.id)) groupMap.set(group.id, group);
      }
    }

    for (const group of groupMap.values()) {
      let tabs = [];
      try {
        tabs = await chrome.tabs.query({ groupId: group.id });
      } catch (_) {
        tabs = [];
      }
      for (const tab of tabs || []) {
        if (!tab || typeof tab.id !== "number") continue;
        const existing = managedTabs.get(tab.id);
        if (existing) {
          // 幂等：只同步分组/窗口信息，不覆盖已有的使用时间
          let dirty = false;
          if (existing.groupId !== group.id) {
            existing.groupId = group.id;
            dirty = true;
          }
          if (existing.windowId !== tab.windowId) {
            existing.windowId = tab.windowId;
            dirty = true;
          }
          if (dirty) commitRegistry().catch(() => {});
          continue;
        }

        const now = Date.now();
        managedTabs.set(tab.id, {
          tabId: tab.id,
          groupId: group.id,
          windowId: tab.windowId,
          url: tab.url || tab.pendingUrl || "",
          createdAt: now,
          lastUsedAt: 0,          // 0 = 历史遗孤，cap 回收时最先被关
          adoptedAt: now,         // 收养时间：空闲回收给 5 分钟宽限，避免重载瞬间被整批清空
          adopted: true
        });
        adopted += 1;
      }
    }
  } catch (e) {
    console.warn("[Bridge] 收养历史 AI 标签页失败:", e);
  }
  if (adopted > 0) {
    console.log(`[Bridge] 已收养 ${adopted} 个历史 AI 标签页`);
  }
  return adopted;
}

/**
 * 收养 → 合并分组 → 数量上限收敛（幂等，可在 init / 每次 restoreRegistry 后安全重复执行）
 */
async function reconcileAiTabs() {
  const result = { adopted: 0, mergedGroups: 0, evicted: [] };
  try {
    result.adopted = await adoptExistingAiTabs();
    result.mergedGroups = await consolidateGroupsAllWindows();
    result.evicted = await enforceCap(config.maxTabs);
    if (result.adopted > 0 || result.mergedGroups > 0 || result.evicted.length > 0) {
      await commitRegistry({ immediate: true });
    }
  } catch (e) {
    console.warn("[Bridge] 收养/合并/上限收敛异常:", e);
  }
  return result;
}

/**
 * 用 chrome.tabs.get 校验登记表存活，并同步 url / windowId / groupId
 */
async function validateRegistryRecords() {
  let changed = false;
  const tabIds = Array.from(managedTabs.keys());
  for (const tabId of tabIds) {
    const rec = managedTabs.get(tabId);
    if (!rec) continue;
    try {
      const tab = await chrome.tabs.get(tabId);
      const liveUrl = tab.url || tab.pendingUrl || "";
      if (typeof tab.windowId === "number" && rec.windowId !== tab.windowId) {
        rec.windowId = tab.windowId;
        changed = true;
      }
      if (liveUrl && !tab.pendingUrl && rec.url !== liveUrl) {
        rec.url = liveUrl;
        changed = true;
      }
      if (typeof tab.groupId === "number" && tab.groupId >= 0 && rec.groupId !== tab.groupId) {
        rec.groupId = tab.groupId;
        changed = true;
      }
      if (typeof rec.lastUsedAt !== "number" || !Number.isFinite(rec.lastUsedAt)) {
        // 保留 0（收养来的历史页用 0 表示“最久未用”），只有非法值才回填
        rec.lastUsedAt = rec.createdAt || Date.now();
        changed = true;
      }
    } catch (e) {
      // 人工关闭 / 浏览器重启后失效 → 从登记表剔除
      managedTabs.delete(tabId);
      inFlightTabIds.delete(tabId);
      changed = true;
    }
  }
  return changed;
}

/**
 * 恢复登记表（并发安全：同一时刻多次调用共用同一个 Promise）
 * 流程：storage.session 读回（每个 SW 生命周期一次）→ chrome.tabs.get 存活校验
 *      → 收养历史孤儿页 + 合并紫色分组 + 数量上限收敛（幂等，每次都会跑）
 */
function restoreRegistry() {
  if (restorePromise) return restorePromise;

  let changed = false;
  const task = (async () => {
    if (!registryLoaded) {
      if (await loadRegistryFromStorage()) changed = true;
      registryLoaded = true;
    }
    if (await validateRegistryRecords()) changed = true;
    if (changed) await commitRegistry({ immediate: false });
    // 契约要求：每次 restoreRegistry 之后都执行“收养 + 合并 + cap 收敛”
    await reconcileAiTabs();
  })();

  restorePromise = task
    .catch((e) => {
      console.warn("[Bridge] 恢复登记表失败:", e);
    })
    .finally(() => {
      restorePromise = null;
    });

  return restorePromise;
}

/**
 * 持久化登记表到 chrome.storage.session（并同步 popup 用到的计数）
 */
async function persistRegistry() {
  const snapshot = listTabsSnapshot();
  try {
    await chrome.storage.session.set({ [REGISTRY_KEY]: snapshot });
  } catch (e) {
    console.warn("[Bridge] 持久化登记表失败:", e);
  }
  try {
    await chrome.storage.local.set({ activeTabsCount: snapshot.length, lastActive: Date.now() });
  } catch (_) {}
}

/**
 * 立即广播 tabs_changed（Host 收到后整体替换本地 managedTabs）
 */
function notifyTabsChanged() {
  try {
    send({ type: "tabs_changed", tabs: listTabsSnapshot() });
  } catch (e) {
    console.warn("[Bridge] 推送 tabs_changed 失败:", e);
  }
}

/**
 * tabs_changed 去抖（touch 高频触发，避免刷屏）
 */
function scheduleTabsChanged(delayMs = TABS_CHANGED_DEBOUNCE_MS) {
  if (tabsChangedTimer) return;
  tabsChangedTimer = setTimeout(() => {
    tabsChangedTimer = null;
    notifyTabsChanged();
  }, Math.max(0, Number(delayMs) || 0));
}

/**
 * 登记表变动统一入口：persist + tabs_changed
 */
async function commitRegistry({ immediate = false } = {}) {
  await persistRegistry();
  if (immediate) {
    if (tabsChangedTimer) {
      clearTimeout(tabsChangedTimer);
      tabsChangedTimer = null;
    }
    notifyTabsChanged();
  } else {
    scheduleTabsChanged();
  }
}

/**
 * 更新最近使用时间（每个针对 tabId 的操作都要调用）
 */
function touchTab(tabId, url) {
  const rec = managedTabs.get(tabId);
  if (!rec) return null;
  rec.lastUsedAt = Date.now();
  if (url) rec.url = url;
  commitRegistry().catch(() => {});
  return rec;
}

function markInFlight(tabId) {
  if (typeof tabId === "number") inFlightTabIds.add(tabId);
}

function unmarkInFlight(tabId) {
  if (typeof tabId === "number") inFlightTabIds.delete(tabId);
}

// -------------------------------------------------------------
// TAB GROUP CONSOLIDATION (同窗口只允许一个紫色分组)
// -------------------------------------------------------------

function aiGroupTitle() {
  return config.groupTitle || GROUP_TITLE;
}

function isAiGroupTitle(title) {
  if (typeof title !== "string") return false;
  const text = title.trim();
  return text === GROUP_TITLE || text === aiGroupTitle();
}

/**
 * 查询某个窗口（windowId 缺省则全窗口）下的 AI 分组
 */
async function findAiGroups(windowId) {
  try {
    const queryInfo = typeof windowId === "number" && windowId > 0 ? { windowId } : {};
    const groups = await chrome.tabGroups.query(queryInfo);
    return (groups || []).filter((g) => isAiGroupTitle(g.title));
  } catch (e) {
    console.warn("[Bridge] 查询标签分组失败:", e);
    return [];
  }
}

/**
 * 把某窗口内所有 AI 分组（标题匹配）合并到第一个分组，空组自然消失
 * @returns 合并掉的分组数量
 */
async function consolidateGroups(windowId) {
  let mergedGroups = 0;
  if (typeof windowId !== "number" || windowId <= 0) return 0;

  try {
    const groups = await findAiGroups(windowId);
    if (groups.length <= 1) return 0;

    const primary = groups[0];
    for (const group of groups.slice(1)) {
      try {
        const tabs = await chrome.tabs.query({ groupId: group.id });
        const tabIds = (tabs || []).map((t) => t.id).filter((id) => typeof id === "number");
        if (tabIds.length > 0) {
          await chrome.tabs.group({ tabIds, groupId: primary.id });
        }
        for (const tab of tabs || []) {
          const rec = managedTabs.get(tab.id);
          if (rec) {
            rec.groupId = primary.id;
            rec.windowId = windowId;
          }
        }
        mergedGroups += 1;
      } catch (e) {
        console.warn("[Bridge] 合并分组失败:", e);
      }
    }

    if (mergedGroups > 0) {
      try {
        await chrome.tabGroups.update(primary.id, { title: aiGroupTitle(), color: config.groupColor || GROUP_COLOR });
      } catch (_) {}
      commitRegistry().catch(() => {});
    }
  } catch (e) {
    console.warn("[Bridge] consolidateGroups 异常:", e);
  }
  return mergedGroups;
}

/**
 * 全窗口分组归一（启动 / 巡检时调用，清理历史遗留的多个紫色分组）
 */
async function consolidateGroupsAllWindows() {
  let merged = 0;
  try {
    const wins = await chrome.windows.getAll({ populate: false });
    for (const win of wins || []) {
      if (!win || typeof win.id !== "number") continue;
      merged += await consolidateGroups(win.id);
    }
  } catch (e) {
    console.warn("[Bridge] 全窗口分组合并失败:", e);
  }
  return merged;
}

/**
 * 把某个标签页放进该窗口唯一的 AI 分组：
 * 有分组就加进去（绝不新建），没有才新建分组（仅一次）
 */
async function ensureAiGroupForTab(tab, groupTitle, groupColor) {
  const title = groupTitle || aiGroupTitle();
  const color = groupColor || config.groupColor || GROUP_COLOR;
  let groupId = null;

  try {
    // 先合并该窗口下历史遗留的多个紫色分组
    await consolidateGroups(tab.windowId);

    const groups = await findAiGroups(tab.windowId);
    if (groups.length > 0) {
      groupId = groups[0].id;
      await chrome.tabs.group({ tabIds: [tab.id], groupId });
      await chrome.tabGroups.update(groupId, { title, color });
      return groupId;
    }

    // 该窗口还没有 AI 分组 → 这一次才新建分组
    groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(groupId, { title, color });
    return groupId;
  } catch (e) {
    console.warn("[Bridge] 标签分组失败（该窗口可能不支持分组）:", e);
    return groupId;
  }
}

// -------------------------------------------------------------
// CAP / IDLE EVICTION（数量硬上限 + 空闲回收）
// -------------------------------------------------------------

function normalizeCap(maxTabs) {
  const value = Number(maxTabs);
  if (Number.isFinite(value) && value > 0) return Math.floor(value);
  return config.maxTabs || DEFAULT_MAX_TABS;
}

async function tabExists(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 关闭一个受管标签页：先 detach debugger 撤销黄色警告条，再关页
 * 注意：不在这里 commit，由调用方批量提交，避免状态抖动
 */
async function closeManagedTab(tabId) {
  if (typeof tabId !== "number") return false;

  const rec = managedTabs.get(tabId) || null;
  inFlightTabIds.delete(tabId);
  attachedTabs.delete(tabId);
  tabStates.delete(tabId);
  const fcWaiter = fileChooserWaiters.get(tabId);
  if (fcWaiter) {
    fileChooserWaiters.delete(tabId);
    try { fcWaiter.resolve(null); } catch (_) {}
  }

  await removeHud(tabId).catch(() => {});
  try {
    await chrome.debugger.detach({ tabId });
  } catch (_) {}

  let removed = false;
  try {
    await chrome.tabs.remove(tabId);
    removed = true;
  } catch (e) {
    console.warn("[Bridge] 关闭标签页失败（可能已不存在）:", e);
    removed = !(await tabExists(tabId));
  }

  if (!removed && rec) {
    // 关闭失败但页面仍在：保留登记，避免变成无人管理的孤儿页
    managedTabs.set(tabId, rec);
    return false;
  }

  // 正常情况 onRemoved 会先一步删表并广播；这里兜底（事件可能在 SW 休眠期间丢失）
  const wasManaged = managedTabs.delete(tabId);
  if (wasManaged) {
    send({ type: "tab_closed", tabId });
  }
  return removed;
}

/**
 * 数量硬上限：按 lastUsedAt 升序关闭最久未使用的（跳过正在执行命令的页）
 */
async function enforceCap(maxTabs) {
  const cap = normalizeCap(maxTabs);
  const evicted = [];
  try {
    const snapshot = listTabsSnapshot();
    if (snapshot.length <= cap) return evicted;

    snapshot.sort((a, b) => {
      const diff = (a.lastUsedAt || 0) - (b.lastUsedAt || 0);
      if (diff !== 0) return diff;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

    const overflow = snapshot.slice(0, snapshot.length - cap);
    for (const item of overflow) {
      if (inFlightTabIds.has(item.tabId)) continue;
      if (await closeManagedTab(item.tabId)) evicted.push(item.tabId);
    }
  } catch (e) {
    console.warn("[Bridge] 超限回收失败:", e);
  }
  return evicted;
}

/**
 * 判断某个受管标签页是否“空闲超时”
 * - 正常页：按 lastUsedAt 计算；
 * - 收养来的历史页（lastUsedAt === 0）：按收养时间 + 宽限期计算，避免扩展刚重载就被整批清空；
 *   手动 cleanup_tabs 传入很小的 maxIdleMs 时，宽限期同步缩短。
 */
function isIdleBeyondThreshold(rec, now, threshold) {
  if (!rec) return false;
  const lastUsed = typeof rec.lastUsedAt === "number" && Number.isFinite(rec.lastUsedAt) ? rec.lastUsedAt : 0;
  if (lastUsed > 0) return now - lastUsed > threshold;
  const adoptedAt = rec.adoptedAt || rec.createdAt || 0;
  if (!adoptedAt) return true;
  return now - adoptedAt > Math.min(threshold, ADOPTED_GRACE_MS);
}

/**
 * 关闭空闲超时的 AI 标签页（默认 30 分钟未使用）
 */
async function closeIdleTabs(maxIdleMs = IDLE_TIMEOUT_MS) {
  const closed = [];
  const now = Date.now();
  const threshold = Number.isFinite(Number(maxIdleMs)) ? Number(maxIdleMs) : IDLE_TIMEOUT_MS;

  try {
    for (const rec of Array.from(managedTabs.values())) {
      if (!rec || inFlightTabIds.has(rec.tabId)) continue;
      if (!isIdleBeyondThreshold(rec, now, threshold)) continue;
      if (await closeManagedTab(rec.tabId)) closed.push(rec.tabId);
    }
  } catch (e) {
    console.warn("[Bridge] 空闲回收失败:", e);
  }
  return closed;
}

/**
 * 巡检维护：恢复登记表（含收养 + 合并 + cap）→ 兜底再合并一次 → 空闲回收
 * 由 bridge_keepalive（每 30 秒）与握手后触发，可把历史积压的 AI 页自动收敛到 cap
 */
async function maintenanceTick() {
  try {
    await restoreRegistry();
    const mergedGroups = await consolidateGroupsAllWindows();
    const closed = await closeIdleTabs(IDLE_TIMEOUT_MS);
    if (mergedGroups > 0 || closed.length > 0) {
      await commitRegistry({ immediate: true });
    }
  } catch (e) {
    console.warn("[Bridge] 巡检维护异常:", e);
  }
}

// -------------------------------------------------------------
// CORE ACTION IMPLEMENTATIONS
// -------------------------------------------------------------

async function getTargetWindowId() {
  try {
    const win = await chrome.windows.getLastFocused({ populate: false });
    if (win && typeof win.id === "number" && win.id > 0) return win.id;
  } catch (e) {
    console.warn("[Bridge] 获取当前窗口失败:", e);
  }
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tabs && tabs[0] && typeof tabs[0].windowId === "number") return tabs[0].windowId;
  } catch (_) {}
  return null;
}

async function focusTab(tabId, windowId) {
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch (e) {
    console.warn("[Bridge] 激活标签页失败:", e);
  }
  if (typeof windowId === "number" && windowId > 0) {
    try {
      await chrome.windows.update(windowId, { focused: true });
    } catch (_) {}
  }
}

function findTabByUrl(url, windowId, dedupeMs) {
  const normalized = normalizeUrl(url);
  if (!normalized) return null;
  const now = Date.now();
  const candidates = listTabsSnapshot()
    .filter((t) => (windowId == null ? true : t.windowId === windowId))
    .filter((t) => normalizeUrl(t.url) === normalized)
    .filter((t) => now - (t.lastUsedAt || t.createdAt || 0) <= dedupeMs)
    .sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  return candidates.length > 0 ? candidates[0] : null;
}

/**
 * 1. open_tab
 * 行为顺序：restoreRegistry → consolidateGroups → 去重/复用 → 新建（复用已有分组）
 *          → attach debugger + HUD → enforceCap → persist + tabs_changed
 */
async function actionOpenTab({
  url = "about:blank",
  groupTitle,
  groupColor,
  active = true,
  reuse = true,
  forceNew = false,
  dedupeMs = DEFAULT_DEDUPE_MS,
  maxTabs
} = {}) {
  const targetUrl = String(url || "about:blank");
  const dedupeWindow = Number.isFinite(Number(dedupeMs)) ? Math.max(0, Number(dedupeMs)) : DEFAULT_DEDUPE_MS;
  const windowId = await getTargetWindowId();
  const mergedGroups = windowId != null ? await consolidateGroups(windowId) : 0;

  // 整个 open_tab 期间锁定目标标签页，避免被巡检/超限回收误关
  let pinnedTabId = null;

  try {
    // ---------------- 复用分支（forceNew !== true 时） ----------------
    if (forceNew !== true) {
      // a. 同 URL 去重：dedupeMs 内命中同一 URL → 直接复用，不新建、不导航
      const duplicate = findTabByUrl(targetUrl, windowId, dedupeWindow);
      if (duplicate) {
        pinnedTabId = duplicate.tabId;
        markInFlight(duplicate.tabId);
        await focusTab(duplicate.tabId, duplicate.windowId);
        await ensureDebuggerAttached(duplicate.tabId);
        await injectAgentHUD(duplicate.tabId, "🤖 AI 代操作已就绪（复用现有页面）");

        const rec = touchTab(duplicate.tabId, targetUrl) || duplicate;
        const evicted = await enforceCap(maxTabs);
        await commitRegistry({ immediate: true });

        return {
          tabId: rec.tabId,
          groupId: rec.groupId,
          windowId: rec.windowId,
          url: rec.url,
          createdAt: rec.createdAt,
          reused: true,
          created: false,
          evicted,
          mergedGroups
        };
      }

      // b. 单页复用：目标窗口内恰好只有 1 个 AI 标签页 → 导航过去（默认路径）
      if (reuse !== false) {
        const inWindow = listTabsSnapshot().filter((t) => (windowId == null ? true : t.windowId === windowId));
        if (inWindow.length === 1) {
          const rec = inWindow[0];
          pinnedTabId = rec.tabId;
          markInFlight(rec.tabId);

          const updated = await reuseTabForUrl(rec.tabId, targetUrl, { groupTitle, groupColor });
          const evicted = await enforceCap(maxTabs);
          await commitRegistry({ immediate: true });

          return {
            tabId: updated.tabId,
            groupId: updated.groupId,
            windowId: updated.windowId,
            url: updated.url,
            createdAt: updated.createdAt,
            reused: true,
            created: false,
            evicted,
            mergedGroups
          };
        }
      }
    }

    // ---------------- 新建分支（forceNew，或窗口内已有 ≥2 个 AI 页） ----------------
    const tab = await createTabInWindow(targetUrl, windowId, active !== false);
    pinnedTabId = tab.id;
    markInFlight(tab.id);

    // 新建时优先复用已有 groupId，绝不每次新建分组
    const groupId = await ensureAiGroupForTab(tab, groupTitle, groupColor);

    await ensureDebuggerAttached(tab.id);

    if (targetUrl && targetUrl !== "about:blank") {
      await waitForTabReady(tab.id, 15000);
    }

    try {
      await injectAgentHUD(tab.id, "🤖 AI 代操作已就绪");
    } catch (_) {}

    const createdAt = Date.now();
    managedTabs.set(tab.id, {
      tabId: tab.id,
      groupId,
      windowId: tab.windowId,
      url: targetUrl,
      createdAt,
      lastUsedAt: createdAt
    });

    const evicted = await enforceCap(maxTabs);
    await commitRegistry({ immediate: true });

    return {
      tabId: tab.id,
      groupId,
      windowId: tab.windowId,
      url: targetUrl,
      createdAt,
      reused: false,
      created: true,
      evicted,
      mergedGroups
    };
  } finally {
    if (pinnedTabId != null) unmarkInFlight(pinnedTabId);
  }
}

async function createTabInWindow(url, windowId, active) {
  const options = { url, active };
  if (typeof windowId === "number" && windowId > 0) options.windowId = windowId;

  try {
    return await chrome.tabs.create(options);
  } catch (e) {
    console.warn("[Bridge] 指定窗口新建标签页失败，回退当前窗口:", e);
    return await chrome.tabs.create({ url, active });
  }
}

/**
 * 复用已有单页并导航过去（同窗口单页复用的核心路径）
 */
async function reuseTabForUrl(tabId, targetUrl, { groupTitle, groupColor } = {}) {
  let rec = managedTabs.get(tabId);
  if (!rec) {
    const now = Date.now();
    rec = { tabId, groupId: null, windowId: null, url: targetUrl, createdAt: now, lastUsedAt: now };
    managedTabs.set(tabId, rec);
  }

  await focusTab(tabId, rec.windowId);
  await ensureDebuggerAttached(tabId);
  await injectAgentHUD(tabId, `🤖 复用现有页面并导航至: ${targetUrl}`);

  try {
    await chrome.tabs.update(tabId, { url: targetUrl, active: true });
  } catch (e) {
    console.warn("[Bridge] 复用页面导航失败:", e);
  }

  if (targetUrl && targetUrl !== "about:blank") {
    await waitForTabReady(tabId, 20000);
  }

  // 导航后校正分组/窗口/URL（保证仍在上文唯一紫色分组内）
  try {
    const tab = await chrome.tabs.get(tabId);
    rec.windowId = tab.windowId;
    rec.url = tab.url || tab.pendingUrl || targetUrl;
    const groupId = await ensureAiGroupForTab(tab, groupTitle, groupColor);
    if (typeof groupId === "number") rec.groupId = groupId;
  } catch (e) {
    console.warn("[Bridge] 复用页面校正分组失败:", e);
    rec.url = targetUrl;
  }

  rec.lastUsedAt = Date.now();
  try {
    await injectAgentHUD(tabId, "🤖 页面加载完成");
  } catch (_) {}
  return rec;
}

/**
 * 2. navigate
 */
async function actionNavigate({ tabId, url }) {
  ensureTabManaged(tabId);
  const rec = managedTabs.get(tabId);
  if (rec) rec.url = url;

  await injectAgentHUD(tabId, `🤖 正在导航至: ${url}`);
  await chrome.tabs.update(tabId, { url });
  await waitForTabComplete(tabId, 20000);

  try {
    const tab = await chrome.tabs.get(tabId);
    if (rec) {
      rec.url = tab.url || url;
      rec.windowId = tab.windowId;
    }
  } catch (_) {}

  touchTab(tabId, rec && rec.url);
  await injectAgentHUD(tabId, "🤖 页面加载完成");
  return { tabId, url, loaded: true };
}

/**
 * 3. click
 * Dispatches CDP human mouse path + click without redundant scripting/el.click().
 */
async function actionClick({ tabId, selector, text, x, y, ref, clickCount = 1, button = "left", human = true }) {
  ensureTabManaged(tabId);
  await ensureDebuggerAttached(tabId);
  await updateHud(tabId, {
    mode: "working",
    text: selector ? `🤖 点击: ${selector}` : ref != null ? `🤖 点击元素 [${ref}]` : `🤖 点击坐标 (${x}, ${y})`
  });

  const target = await resolveStepTarget(tabId, { selector, text, x, y, ref });
  await dispatchHumanClick(tabId, target.x, target.y, { button, clickCount, human });

  return { clicked: true, x: target.x, y: target.y, selector, ref: target.ref ?? null };
}

/**
 * 4. type
 * Penetrate React/Vue controlled component input (Section 4.1)
 */
async function actionType({ tabId, selector, text, clear = true, pressEnter = false }) {
  ensureTabManaged(tabId);
  await injectAgentHUD(tabId, `🤖 正在输入内容至: ${selector}`);

  const execResult = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel, val, doClear, doEnter) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error("Input element not found: " + sel);

      el.focus();

      // Detect input vs textarea prototype
      const isTextArea = el instanceof HTMLTextAreaElement;
      const proto = isTextArea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

      const finalVal = doClear ? val : (el.value || "") + val;

      if (nativeSetter) {
        nativeSetter.call(el, finalVal);
      } else {
        el.value = finalVal;
      }

      // Dispatch full synthetic event chain
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

      if (doEnter) {
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        el.dispatchEvent(new KeyboardEvent("keypress", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
      }

      return { length: finalVal.length, value: finalVal };
    },
    args: [selector, text, clear, pressEnter]
  });

  return { typed: true, selector, length: text.length, result: execResult?.[0]?.result };
}

/**
 * 5. date_pick (Section 4.2)
 * Micro-timing control for Range DatePickers
 */
async function actionDatePicker({ tabId, selector, startDate, endDate }) {
  ensureTabManaged(tabId);
  await injectAgentHUD(tabId, `🤖 正在选择日期区间: ${startDate} ~ ${endDate || ""}`);

  const scriptResult = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (sel, start, end) => {
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const picker = document.querySelector(sel);
      if (!picker) throw new Error("DatePicker element not found: " + sel);

      picker.scrollIntoView({ behavior: "instant", block: "center" });
      picker.click();
      await sleep(400);

      // Search for start day in open panels
      const findAndClickCell = (dayText) => {
        const cells = Array.from(document.querySelectorAll("td, button, .ant-picker-cell-inner, .el-date-table-cell"));
        const match = cells.find((c) => c.innerText?.trim() === String(dayText) && !c.classList.contains("disabled"));
        if (match) {
          match.click();
          return true;
        }
        return false;
      };

      const startDay = parseInt(start.split("-").pop(), 10) || start;
      const clickedStart = findAndClickCell(startDay);

      if (end) {
        await sleep(650); // Timing pause for framework re-render (Section 4.2)
        const endDay = parseInt(end.split("-").pop(), 10) || end;
        findAndClickCell(endDay);
      }

      await sleep(300);
      document.body.click(); // Close panel by blurring
      return { clickedStart, startDate: start, endDate: end };
    },
    args: [selector, startDate, endDate || null]
  });

  return { success: true, details: scriptResult?.[0]?.result };
}

/**
 * 6. select_option (Section 4.3)
 * Handles search filter and virtual scrolling select
 */
async function actionSelectOption({ tabId, containerSelector, searchSelector, query, optionText }) {
  ensureTabManaged(tabId);
  await injectAgentHUD(tabId, `🤖 正在选择下拉项: ${optionText}`);

  const scriptResult = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (contSel, searchSel, q, optText) => {
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const container = document.querySelector(contSel);
      if (!container) throw new Error("Select container not found: " + contSel);

      container.click();
      await sleep(300);

      if (searchSel && q) {
        const searchInput = document.querySelector(searchSel);
        if (searchInput) {
          searchInput.focus();
          const proto = window.HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (nativeSetter) nativeSetter.call(searchInput, q);
          else searchInput.value = q;
          searchInput.dispatchEvent(new Event("input", { bubbles: true }));
          await sleep(400);
        }
      }

      // Find candidate
      const items = Array.from(document.querySelectorAll(".ant-select-item-option, .el-select-dropdown__item, [role='option'], li"));
      const target = items.find((it) => it.innerText?.includes(optText));
      if (!target) {
        document.body.click();
        throw new Error(`Option matching '${optText}' not found in dropdown list`);
      }

      target.click();
      await sleep(200);
      document.body.click();
      return { selected: optText };
    },
    args: [containerSelector, searchSelector || null, query || null, optionText]
  });

  return { success: true, optionText, result: scriptResult?.[0]?.result };
}

/**
 * 7. evaluate
 * Runs JavaScript expression in page context via CDP Runtime.evaluate
 */
async function actionEvaluate({ tabId, script }) {
  ensureTabManaged(tabId);
  const evalResult = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
    expression: script,
    returnByValue: true,
    awaitPromise: true
  });

  if (evalResult.exceptionDetails) {
    throw new Error(evalResult.exceptionDetails.text || evalResult.exceptionDetails.exception?.description || "Evaluation error");
  }

  return { result: evalResult.result?.value };
}

/**
 * 8. get_content
 * Extracts text, interactive elements, or outerHTML
 */
async function actionGetContent({ tabId, selector, format = "text" }) {
  ensureTabManaged(tabId);

  const scriptResult = await chrome.scripting.executeScript({
    target: { tabId },
    func: (sel, fmt) => {
      const root = sel ? document.querySelector(sel) : document.body;
      if (!root) throw new Error("Target element not found: " + sel);

      const title = document.title;
      const url = window.location.href;

      if (fmt === "html") {
        return {
          title,
          url,
          html: root.outerHTML.slice(0, 50000)
        };
      }

      if (fmt === "elements") {
        // Collect interactive elements
        const elements = [];
        const interactiveNodes = root.querySelectorAll("button, a, input, select, textarea, [role='button'], [tabindex='0']");
        interactiveNodes.forEach((node, idx) => {
          if (idx >= 100) return; // Cap at 100
          const rect = node.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return; // not visible

          let text = node.innerText?.trim() || node.getAttribute("placeholder") || node.getAttribute("aria-label") || node.getAttribute("title") || "";
          if (text.length > 50) text = text.slice(0, 50) + "...";

          // Generate simple unique selector
          let computedSelector = node.id ? `#${node.id}` : "";
          if (!computedSelector && node.className) {
            const firstClass = String(node.className).split(" ")[0];
            if (firstClass) computedSelector = `${node.tagName.toLowerCase()}.${firstClass}`;
          }
          if (!computedSelector) {
            computedSelector = node.tagName.toLowerCase();
          }

          elements.push({
            tag: node.tagName.toLowerCase(),
            type: node.getAttribute("type") || null,
            text,
            selector: computedSelector,
            rect: {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              width: Math.round(rect.width),
              height: Math.round(rect.height)
            }
          });
        });
        return { title, url, elementsCount: elements.length, elements };
      }

      // Default: clean plain text
      const text = root.innerText || "";
      return {
        title,
        url,
        text: text.slice(0, 30000)
      };
    },
    args: [selector || null, format]
  });

  return scriptResult?.[0]?.result;
}

/**
 * 9. screenshot
 * Captures PNG/JPEG screenshot via CDP Page.captureScreenshot (with fromSurface + optimizeForSpeed)
 */
async function actionScreenshot({ tabId, format = "png", quality = 80, maxWidth = 0 }) {
  ensureTabManaged(tabId);
  await ensureDebuggerAttached(tabId);

  const fmt = format === "jpeg" ? "jpeg" : "png";
  const params = { format: fmt, fromSurface: true, optimizeForSpeed: true };
  if (fmt === "jpeg") {
    params.quality = Math.max(10, Math.min(100, Number(quality) || 80));
  }

  const result = await sendCdp(tabId, "Page.captureScreenshot", params);
  let base64 = result?.data || "";
  if (maxWidth > 0 && base64) {
    const rendered = await renderFastShot(base64, fmt === "jpeg" ? "image/jpeg" : "image/png", [], {
      maxWidth,
      som: false,
      format: fmt,
      quality: (params.quality || 85) / 100
    });
    base64 = rendered.base64;
  }
  return { format: fmt, base64 };
}

/**
 * 10. set_hud (Section 3.2)
 */
async function actionSetHud({ tabId, message }) {
  ensureTabManaged(tabId);
  await injectAgentHUD(tabId, message);
  return { success: true };
}

/**
 * 11. detach_tab (Section 5)
 */
async function actionDetachTab({ tabId }) {
  attachedTabs.delete(tabId);
  tabStates.delete(tabId);
  await removeHud(tabId).catch(() => {});
  try {
    await chrome.debugger.detach({ tabId });
  } catch (e) {
    console.warn("[Bridge] Detach warning:", e);
  }
  return { detached: true, tabId };
}

/**
 * 12. close_tab (Section 5)
 */
async function actionCloseTab({ tabId }) {
  if (!tabId) {
    throw new Error("Missing required tabId parameter");
  }
  const removed = await closeManagedTab(tabId);
  await commitRegistry({ immediate: true });
  return { closed: true, tabId, removed };
}

/**
 * 13. cleanup_tabs
 * all:true → 关闭全部 AI 标签页（keepTabId 除外）
 * 否则只关闭空闲超过 maxIdleMs 的（默认 30 分钟）
 */
async function actionCleanupTabs({ all = false, maxIdleMs = IDLE_TIMEOUT_MS, keepTabId = 0 } = {}) {
  const keepId = Number(keepTabId) || 0;
  const idleLimit = Number.isFinite(Number(maxIdleMs)) ? Number(maxIdleMs) : IDLE_TIMEOUT_MS;
  const closeAll = all === true || all === "true";
  const now = Date.now();
  const closed = [];
  const kept = [];

  const snapshot = listTabsSnapshot();
  for (const item of snapshot) {
    if (item.tabId === keepId) {
      kept.push(item.tabId);
      continue;
    }
    // 正在执行命令的标签页不回收
    if (inFlightTabIds.has(item.tabId)) {
      kept.push(item.tabId);
      continue;
    }
    const rec = managedTabs.get(item.tabId);
    const shouldClose = closeAll || isIdleBeyondThreshold(rec, now, idleLimit);
    if (shouldClose) {
      if (await closeManagedTab(item.tabId)) closed.push(item.tabId);
      else kept.push(item.tabId);
    } else {
      kept.push(item.tabId);
    }
  }

  await commitRegistry({ immediate: true });
  return { closed, kept };
}

/**
 * Raw CDP command execution
 */
async function actionRawCDP({ tabId, method, cdpParams = {} }) {
  ensureTabManaged(tabId);
  const result = await chrome.debugger.sendCommand({ tabId }, method, cdpParams);
  return result;
}

// -------------------------------------------------------------
// HELPER FUNCTIONS
// -------------------------------------------------------------

function ensureTabManaged(tabId) {
  if (!tabId) {
    throw new Error("Missing required tabId parameter");
  }
  // 所有针对 tabId 的操作都刷新最近使用时间，供上限/空闲回收判断
  touchTab(tabId);
}

/**
 * 确保 debugger 已附着并启用必要域（已附着时立即返回，消灭高频 RPC 往返）
 */
async function ensureDebuggerAttached(tabId, { ensureHudBar = true } = {}) {
  const st = getTabState(tabId);

  if (attachedTabs.has(tabId)) {
    if (ensureHudBar && !st.hudInjected) {
      await ensureHud(tabId, { mode: st.paused ? "paused" : "working", text: st.hudText }).catch(() => {});
    }
    return true;
  }

  let attached = false;
  try {
    const targets = await chrome.debugger.getTargets();
    attached = (targets || []).some((t) => t.tabId === tabId && t.attached);
  } catch (e) {
    console.warn("[Bridge] 读取 debugger 目标失败:", e);
  }

  if (!attached) {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      attached = true;
    } catch (e) {
      const msg = e?.message || "";
      if (/another debugger is already attached/i.test(msg)) {
        attached = true;
      } else {
        throw e;
      }
    }
  }

  attachedTabs.add(tabId);

  for (const [method, params] of [
    ["Page.enable", {}],
    ["Runtime.enable", {}],
    ["DOM.enable", {}],
    ["Page.setLifecycleEventsEnabled", { enabled: true }],
    ["Emulation.setFocusEmulationEnabled", { enabled: true }],
    ["Runtime.addBinding", { name: HUD_BINDING, executionContextName: HUD_WORLD }]
  ]) {
    await sendCdp(tabId, method, params).catch(() => {});
  }

  if (ensureHudBar) {
    await ensureHud(tabId, { mode: st.paused ? "paused" : "working", text: st.hudText }).catch(() => {});
  }
  return attached;
}

// -------------------------------------------------------------
// ZERO-STUTTER CDP ISOLATED-WORLD HUD & VIRTUAL CURSOR
// -------------------------------------------------------------

async function getHudSource() {
  if (!hudSourceCache) {
    const resp = await fetch(chrome.runtime.getURL("hud.js"));
    if (!resp.ok) throw new Error("Failed to load hud.js");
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

async function ensureHud(tabId, hudState = { mode: "working", text: "🤖 AI 操作中…", reason: "" }) {
  const st = getTabState(tabId);
  try {
    const src = await getHudSource();
    const stateJson = JSON.stringify({
      mode: hudState.mode || (st.paused ? "paused" : "working"),
      text: hudState.text || st.hudText || "🤖 AI 操作中…",
      reason: hudState.reason || ""
    });
    const fullScript = `${src}\nglobalThis.__ubbHud?.setState(${stateJson});`;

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
    }
    await evalInHudWorld(tabId, fullScript).catch(() => {});
    st.hudInjected = true;
  } catch (e) {
    console.warn("[Bridge] 注入零卡顿 HUD 失败:", e);
  }
}

async function updateHud(tabId, hudState) {
  const st = getTabState(tabId);
  if (hudState?.text) st.hudText = hudState.text;
  try {
    await ensureDebuggerAttached(tabId, { ensureHudBar: false });
    const applied = await evalInHudWorld(
      tabId,
      `Boolean(globalThis.__ubbHud?.setState(${JSON.stringify(hudState)}))`
    );
    if (!applied) {
      await ensureHud(tabId, hudState);
    }
  } catch (_) {
    await ensureHud(tabId, hudState).catch(() => {});
  }
}

function moveHudCursor(tabId, x, y, kind = "move") {
  evalInHudWorld(
    tabId,
    `globalThis.__ubbHud?.pointer(${Math.round(Number(x) || 0)}, ${Math.round(Number(y) || 0)}, ${JSON.stringify(kind)})`
  ).catch(() => {});
}

async function removeHud(tabId) {
  const st = tabStates.get(tabId);
  if (st?.hudScriptId) {
    await sendCdp(tabId, "Page.removeScriptToEvaluateOnNewDocument", {
      identifier: st.hudScriptId
    }).catch(() => {});
    st.hudScriptId = null;
  }
  await evalInHudWorld(tabId, `globalThis.__ubbHud?.dispose?.()`).catch(() => {});
}

/**
 * Dynamic HUD Status Update (CDP Isolated World - zero executeScript overhead)
 */
async function injectAgentHUD(tabId, message) {
  await updateHud(tabId, { mode: "working", text: String(message || "🤖 AI 操作中…"), reason: "" });
}

// -------------------------------------------------------------
// IN-EXTENSION MUSE-GRADE INPUT, SETTLE & OBSERVE ENGINE
// -------------------------------------------------------------

const SPECIAL_KEYS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " }
};

async function resolveStepTarget(tabId, step = {}) {
  if (typeof step.x === "number" && typeof step.y === "number" && Number.isFinite(step.x) && Number.isFinite(step.y)) {
    return { x: Math.round(step.x), y: Math.round(step.y), ref: null };
  }

  const st = getTabState(tabId);
  if (step.ref !== undefined && step.ref !== null && step.ref !== "") {
    const key = String(step.ref).replace(/^e/i, "").trim();
    const rec = st.refMap.get(key);
    if (!rec) {
      throw new Error(`未知或过期的元素编号 [${step.ref}]，请先执行 observe 获取最新编号`);
    }
    return { x: rec.x, y: rec.y, ref: key };
  }

  if (step.selector || step.text) {
    const selJson = JSON.stringify(step.selector || null);
    const txtJson = JSON.stringify(step.text || null);
    const evalRes = await sendCdp(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const sel = ${selJson};
        const txt = ${txtJson};
        let el = sel ? document.querySelector(sel) : null;
        if (!el && txt) {
          const all = document.querySelectorAll('button,a,input,textarea,select,[role="button"],[role="tab"],[role="menuitem"],[role="option"],label,span,div');
          for (const node of all) {
            if (node.closest && node.closest('#__ubb_hud_host__')) continue;
            const t = (node.innerText || node.getAttribute('aria-label') || node.getAttribute('placeholder') || '').trim();
            if (t && t.includes(txt)) {
              const r = node.getBoundingClientRect();
              if (r.width >= 4 && r.height >= 4) { el = node; break; }
            }
          }
        }
        if (!el) return { found: false };
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`,
      returnByValue: true
    });
    const info = evalRes?.result?.value;
    if (!info || !info.found) {
      throw new Error(`未找到目标元素: ${step.selector || step.text}`);
    }
    return { x: info.x, y: info.y, ref: null };
  }

  throw new Error("操作缺少定位目标：请提供 ref、x/y 坐标、selector 或 text");
}

async function dispatchHumanMove(tabId, tx, ty, human = true) {
  const st = getTabState(tabId);
  const destX = Math.round(Number(tx) || 0);
  const destY = Math.round(Number(ty) || 0);

  if (!human) {
    await sendCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: destX, y: destY });
    st.cursor = { x: destX, y: destY };
    moveHudCursor(tabId, destX, destY, "move");
    return;
  }

  const sx = st.cursor.x;
  const sy = st.cursor.y;
  const dist = Math.hypot(destX - sx, destY - sy);
  const steps = dist < 40 ? 2 : dist < 240 ? 5 : 7;

  moveHudCursor(tabId, destX, destY, "move");
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = 1 - Math.pow(1 - t, 3);
    const jx = i < steps ? (Math.random() - 0.5) * 2.4 : 0;
    const jy = i < steps ? (Math.random() - 0.5) * 2.4 : 0;
    const cx = Math.max(0, Math.round(sx + (destX - sx) * ease + jx));
    const cy = Math.max(0, Math.round(sy + (destY - sy) * ease + jy));
    await sendCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
    if (i < steps) {
      await sleep(10 + Math.floor(Math.random() * 6));
    }
  }
  st.cursor = { x: destX, y: destY };
}

async function dispatchHumanClick(tabId, tx, ty, { button = "left", clickCount = 1, human = true } = {}) {
  const destX = Math.round(Number(tx) || 0);
  const destY = Math.round(Number(ty) || 0);
  await dispatchHumanMove(tabId, destX, destY, human);
  if (human) await sleep(22);

  moveHudCursor(tabId, destX, destY, "down");
  await sendCdp(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: destX,
    y: destY,
    button,
    clickCount
  });
  if (human) await sleep(28);

  moveHudCursor(tabId, destX, destY, "up");
  await sendCdp(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: destX,
    y: destY,
    button,
    clickCount
  });
}

async function dispatchKey(tabId, keySpec) {
  const raw = String(keySpec || "");
  if (!raw) return;

  let modifiers = 0;
  let mainKey = raw;
  if (raw.includes("+") && raw.length > 1) {
    const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
    mainKey = parts.pop() || "";
    for (const mod of parts) {
      const lower = mod.toLowerCase();
      if (lower === "alt") modifiers |= 1;
      else if (lower === "control" || lower === "ctrl") modifiers |= 2;
      else if (lower === "meta" || lower === "cmd" || lower === "command") modifiers |= 4;
      else if (lower === "shift") modifiers |= 8;
    }
  }

  const spec = SPECIAL_KEYS[mainKey];
  if (spec) {
    const base = { ...spec, modifiers };
    delete base.text;
    const down = { type: "rawKeyDown", ...base };
    if (spec.text && modifiers === 0) down.text = spec.text;
    await sendCdp(tabId, "Input.dispatchKeyEvent", down);
    await sendCdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return;
  }

  if (mainKey.length === 1 && modifiers !== 0) {
    const upper = mainKey.toUpperCase();
    const vk = upper.charCodeAt(0);
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : mainKey;
    await sendCdp(tabId, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: mainKey,
      code,
      windowsVirtualKeyCode: vk,
      modifiers
    });
    await sendCdp(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: mainKey,
      code,
      windowsVirtualKeyCode: vk,
      modifiers
    });
    return;
  }

  await sendCdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: mainKey, text: mainKey, modifiers });
  await sendCdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: mainKey, modifiers });
}

async function dispatchHumanType(tabId, value, { clear = false, pressEnter = false, human = true } = {}) {
  const str = String(value ?? "");

  if (clear) {
    const clearRes = await sendCdp(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const el = document.activeElement;
        if (!el) return false;
        const tag = (el.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          el.select?.();
          return Boolean(el.value);
        }
        if (el.isContentEditable) {
          const s = window.getSelection();
          const r = document.createRange();
          r.selectNodeContents(el);
          s.removeAllRanges();
          s.addRange(r);
          return Boolean(el.textContent);
        }
        return false;
      })()`,
      returnByValue: true
    });
    if (clearRes?.result?.value) {
      await dispatchKey(tabId, "Backspace");
      await sleep(20);
    }
  }

  if (str.length > 0) {
    if (!human || str.length <= 20) {
      await sendCdp(tabId, "Input.insertText", { text: str });
    } else {
      let idx = 0;
      while (idx < str.length) {
        const step = 8 + Math.floor(Math.random() * 9);
        await sendCdp(tabId, "Input.insertText", { text: str.slice(idx, idx + step) });
        idx += step;
        if (idx < str.length) {
          await sleep(15 + Math.floor(Math.random() * 11));
        }
      }
    }
  }

  if (pressEnter) {
    await sleep(30);
    await dispatchKey(tabId, "Enter");
  }
}

async function dispatchScroll(tabId, x, y, deltaY = 400, deltaX = 0, human = true) {
  const st = getTabState(tabId);
  const tx = typeof x === "number" && Number.isFinite(x) ? Math.round(x) : st.cursor.x;
  const ty = typeof y === "number" && Number.isFinite(y) ? Math.round(y) : st.cursor.y;
  if (Math.hypot(tx - st.cursor.x, ty - st.cursor.y) > 25) {
    await dispatchHumanMove(tabId, tx, ty, human);
  }
  await sendCdp(tabId, "Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: tx,
    y: ty,
    deltaX: Number(deltaX) || 0,
    deltaY: Number(deltaY) || 0
  });
}

async function dispatchUpload(tabId, step = {}) {
  const files = Array.isArray(step.files)
    ? step.files.map(String)
    : step.file
      ? [String(step.file)]
      : [];
  if (files.length === 0) {
    throw new Error("upload 操作缺少 files 或 file 路径");
  }

  const timeoutMs = Math.max(1000, Math.min(30000, Number(step.timeoutMs) || 6000));
  let resolveFc = null;
  const fcPromise = new Promise((resolve) => {
    resolveFc = resolve;
  });

  const timer = setTimeout(() => {
    if (fileChooserWaiters.get(tabId)?.resolve === resolveFc) {
      fileChooserWaiters.delete(tabId);
    }
    resolveFc(null);
  }, timeoutMs);

  fileChooserWaiters.set(tabId, {
    resolve: (val) => {
      clearTimeout(timer);
      fileChooserWaiters.delete(tabId);
      resolveFc(val);
    }
  });

  await sendCdp(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
  try {
    if (step.ref !== undefined || step.x !== undefined || step.selector || step.text) {
      const target = await resolveStepTarget(tabId, step);
      await dispatchHumanClick(tabId, target.x, target.y, { human: step.human !== false });
    }

    const fc = await fcPromise;
    let backendNodeId = fc?.backendNodeId;

    if (!backendNodeId) {
      const evalRes = await sendCdp(tabId, "Runtime.evaluate", {
        expression: `document.querySelector('input[type="file"]')`,
        returnByValue: false
      });
      const objectId = evalRes?.result?.objectId;
      if (objectId) {
        try {
          const desc = await sendCdp(tabId, "DOM.describeNode", { objectId });
          backendNodeId = desc?.node?.backendNodeId;
        } finally {
          await sendCdp(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
        }
      }
    }

    if (!backendNodeId) {
      throw new Error("未捕获到文件选择器对话框或 input[type=file]");
    }

    await sendCdp(tabId, "DOM.setFileInputFiles", { backendNodeId, files });
    return { uploaded: files.length, backendNodeId };
  } finally {
    clearTimeout(timer);
    if (fileChooserWaiters.get(tabId)?.resolve === resolveFc) {
      fileChooserWaiters.delete(tabId);
    }
    await sendCdp(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
  }
}

/**
 * Muse-style lightweight DOM quiet-window + double-rAF render fence settlement
 */
async function settleTab(tabId, { quietMs = 180, timeoutMs = 2500 } = {}) {
  const qMs = Math.max(40, Math.min(2000, Number(quietMs) || 180));
  const tMs = Math.max(200, Math.min(10000, Number(timeoutMs) || 2500));
  try {
    const res = await sendCdp(tabId, "Runtime.evaluate", {
      expression: `new Promise((resolve) => {
        const start = performance.now();
        let done = false;
        let quietTimer = null;
        let maxTimer = null;
        let observer = null;

        const finish = (reason) => {
          if (done) return;
          done = true;
          if (quietTimer) clearTimeout(quietTimer);
          if (maxTimer) clearTimeout(maxTimer);
          try { observer?.disconnect(); } catch (_) {}
          if (document.visibilityState === 'hidden') {
            resolve({ settled: true, reason, elapsedMs: Math.round(performance.now() - start) });
            return;
          }
          let rAfFallback = setTimeout(() => {
            resolve({ settled: true, reason: reason + '+raf_timeout', elapsedMs: Math.round(performance.now() - start) });
          }, 120);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              clearTimeout(rAfFallback);
              resolve({ settled: true, reason, elapsedMs: Math.round(performance.now() - start) });
            });
          });
        };

        const bumpQuiet = () => {
          if (done) return;
          if (quietTimer) clearTimeout(quietTimer);
          quietTimer = setTimeout(() => finish('quiet'), ${qMs});
        };

        const root = document.body || document.documentElement;
        if (root) {
          observer = new MutationObserver((records) => {
            for (const rec of records) {
              const target = rec.target;
              if (target && target.id === '__ubb_hud_host__') continue;
              bumpQuiet();
              break;
            }
          });
          observer.observe(root, { childList: true, subtree: true, attributes: true });
        }

        maxTimer = setTimeout(() => finish('timeout'), ${tMs});
        bumpQuiet();
      })`,
      awaitPromise: true,
      returnByValue: true
    });
    return res?.result?.value || { settled: true, reason: "fallback" };
  } catch (_) {
    await sleep(Math.min(qMs, 200));
    return { settled: false, reason: "eval_error" };
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Downscale + optional SoM numbered boxes + JPEG re-encode inside Service Worker OffscreenCanvas
 */
async function renderFastShot(rawBase64, mimeType, elements, { maxWidth = 1280, som = true, format = "jpeg", quality = 0.72 } = {}) {
  try {
    if (!rawBase64 || typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
      return { base64: rawBase64, mimeType };
    }
    const binStr = atob(rawBase64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    const blob = new Blob([bytes], { type: mimeType || "image/jpeg" });
    const bitmap = await createImageBitmap(blob);

    try {
      const srcW = bitmap.width || 1;
      const srcH = bitmap.height || 1;
      const targetMaxW = Number(maxWidth) > 0 ? Number(maxWidth) : srcW;
      const scale = srcW > targetMaxW ? targetMaxW / srcW : 1;
      const dstW = Math.max(1, Math.round(srcW * scale));
      const dstH = Math.max(1, Math.round(srcH * scale));

      const needRedraw = scale < 1 || (som && Array.isArray(elements) && elements.length > 0);
      if (!needRedraw) {
        return { base64: rawBase64, mimeType, width: srcW, height: srcH };
      }

      const canvas = new OffscreenCanvas(dstW, dstH);
      const ctx = canvas.getContext("2d");
      if (!ctx) return { base64: rawBase64, mimeType };

      ctx.drawImage(bitmap, 0, 0, dstW, dstH);

      if (som && Array.isArray(elements) && elements.length > 0) {
        const vw = elements[0]?._vw || dstW;
        const vh = elements[0]?._vh || dstH;
        const sx = dstW / vw;
        const sy = dstH / vh;
        const palette = ["#ef4444", "#2563eb", "#10b981", "#d97706", "#9333ea", "#0891b2"];
        ctx.font = "bold 11px sans-serif";
        ctx.textBaseline = "top";

        for (let i = 0; i < elements.length; i++) {
          const el = elements[i];
          if (!el || !el.rect) continue;
          const [rx, ry, rw, rh] = el.rect;
          const x1 = Math.max(0, Math.round(rx * sx));
          const y1 = Math.max(0, Math.round(ry * sy));
          const w = Math.max(2, Math.round(rw * sx));
          const h = Math.max(2, Math.round(rh * sy));
          const color = palette[i % palette.length];

          ctx.strokeStyle = color;
          ctx.lineWidth = 1.8;
          ctx.strokeRect(x1, y1, w, h);

          const label = String(el.ref);
          const tw = ctx.measureText(label).width;
          const bw = Math.ceil(tw + 7);
          const bh = 15;
          const bx = Math.min(dstW - bw, x1);
          const by = Math.max(0, y1 - bh);

          ctx.fillStyle = color;
          ctx.fillRect(bx, by, bw, bh);
          ctx.fillStyle = "#ffffff";
          ctx.fillText(label, bx + 3.5, by + 2);
        }
      }

      const outMime = format === "png" ? "image/png" : "image/jpeg";
      const outBlob = await canvas.convertToBlob({
        type: outMime,
        quality: outMime === "image/jpeg" ? Math.max(0.2, Math.min(0.98, Number(quality) || 0.72)) : undefined
      });
      const outBuf = await outBlob.arrayBuffer();
      return { base64: arrayBufferToBase64(outBuf), mimeType: outMime, width: dstW, height: dstH };
    } finally {
      bitmap.close?.();
    }
  } catch (e) {
    console.warn("[Bridge] renderFastShot 降级为原图:", e);
    return { base64: rawBase64, mimeType };
  }
}

async function actionObserve(tabId, opts = {}) {
  ensureTabManaged(tabId);
  await ensureDebuggerAttached(tabId);

  const maxElements = Math.max(10, Math.min(150, Number(opts.maxElements ?? opts.max_elements) || 80));
  const wantShot = opts.screenshot !== false;
  const wantSom = opts.som !== false;
  const maxWidth = Number(opts.maxWidth ?? opts.max_width ?? 1280);
  const qNum = Number(opts.quality) || 72;

  const collectRes = await sendCdp(tabId, "Runtime.evaluate", {
    expression: `(() => {
      const maxEls = ${maxElements};
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      const hud = document.getElementById('__ubb_hud_host__');

      const sel = 'button,a[href],input,textarea,select,[role="button"],[role="tab"],[role="option"],[role="menuitem"],[role="radio"],[role="checkbox"],[role="textbox"],[role="combobox"],[contenteditable="true"],[aria-label]';
      const nodes = document.querySelectorAll(sel);
      const candidates = [];
      const seen = new Set();

      for (const el of nodes) {
        if (seen.has(el)) continue;
        if (hud && hud.contains(el)) continue;
        seen.add(el);
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        if (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) continue;
        const st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) continue;

        const tag = (el.tagName || '').toLowerCase();
        const role = el.getAttribute('role') || '';
        const type = (el.getAttribute('type') || '').toLowerCase();
        let label = (
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          (el.innerText || el.textContent || '')
        ).replace(/\\s+/g, ' ').trim();
        if (label.length > 64) label = label.slice(0, 61) + '...';

        let value = undefined;
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          if (type === 'password') value = '[REDACTED]';
          else if (el.value) value = String(el.value).slice(0, 40);
        } else if (el.isContentEditable && el.textContent) {
          value = el.textContent.trim().slice(0, 40);
        }

        const rx = Math.max(0, Math.round(r.left));
        const ry = Math.max(0, Math.round(r.top));
        const rw = Math.min(vw - rx, Math.round(r.width));
        const rh = Math.min(vh - ry, Math.round(r.height));
        if (rw < 4 || rh < 4) continue;

        candidates.push({
          tag,
          role: role || undefined,
          type: type || undefined,
          label,
          value,
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') || undefined,
          x: Math.round(rx + rw / 2),
          y: Math.round(ry + rh / 2),
          rect: [rx, ry, rw, rh],
          _vw: vw,
          _vh: vh
        });
        if (candidates.length >= maxEls) break;
      }

      const alerts = [];
      for (const node of document.querySelectorAll('[role="alert"],[aria-live="assertive"],.error,[data-testid*="error"]')) {
        if (hud && hud.contains(node)) continue;
        const txt = (node.innerText || '').replace(/\\s+/g, ' ').trim();
        if (txt && txt.length <= 200 && !alerts.includes(txt)) {
          alerts.push(txt);
          if (alerts.length >= 5) break;
        }
      }

      return {
        url: window.location.href,
        title: document.title || '',
        viewport: { vw, vh, dpr: window.devicePixelRatio || 1 },
        alerts,
        elements: candidates
      };
    })()`,
    returnByValue: true
  });

  const payload = collectRes?.result?.value || {
    url: "",
    title: "",
    viewport: { vw: 1280, vh: 720, dpr: 1 },
    alerts: [],
    elements: []
  };

  const st = getTabState(tabId);
  st.refMap.clear();
  const cleanElements = (payload.elements || []).map((el, idx) => {
    const ref = idx + 1;
    st.refMap.set(String(ref), { x: el.x, y: el.y, rect: el.rect, tag: el.tag, label: el.label });
    return {
      ref,
      tag: el.tag,
      ...(el.role ? { role: el.role } : {}),
      ...(el.type ? { type: el.type } : {}),
      label: el.label,
      ...(el.value !== undefined ? { value: el.value } : {}),
      ...(el.disabled ? { disabled: true } : {}),
      x: el.x,
      y: el.y,
      rect: el.rect,
      _vw: el._vw,
      _vh: el._vh
    };
  });

  let screenshotBase64 = null;
  let mimeType = null;
  if (wantShot) {
    const shot = await sendCdp(tabId, "Page.captureScreenshot", {
      format: "jpeg",
      quality: Math.max(20, Math.min(98, qNum)),
      fromSurface: true,
      optimizeForSpeed: true
    });
    if (shot?.data) {
      const rendered = await renderFastShot(shot.data, "image/jpeg", cleanElements, {
        maxWidth,
        som: wantSom,
        format: "jpeg",
        quality: qNum / 100
      });
      screenshotBase64 = rendered.base64;
      mimeType = rendered.mimeType;
    }
  }

  const publicElements = cleanElements.map(({ _vw, _vh, ...rest }) => rest);
  return {
    tabId,
    url: payload.url,
    title: payload.title,
    viewport: payload.viewport,
    paused: Boolean(st.paused),
    alerts: payload.alerts || [],
    elements: publicElements,
    screenshotBase64,
    mimeType
  };
}

/**
 * 14. act (Muse-style multi-step combo + settle + inline observe)
 */
async function actionAct(params = {}) {
  const startMs = Date.now();
  const tabId = params.tabId;
  ensureTabManaged(tabId);
  await ensureDebuggerAttached(tabId);

  const st = getTabState(tabId);
  const steps = Array.isArray(params.steps) ? params.steps : [];
  if (steps.length > 20) {
    throw new Error("单次 browser_act 最多支持 20 个 steps");
  }

  const stepsResults = [];
  let pausedAbort = false;

  for (let i = 0; i < steps.length; i++) {
    if (st.paused) {
      pausedAbort = true;
      break;
    }
    const step = steps[i] || {};
    const op = String(step.op || step.action || "").toLowerCase();
    const human = step.human !== false;

    if (step.hud) {
      await updateHud(tabId, { mode: "working", text: String(step.hud) });
    }

    if (op === "click" || op === "dblclick") {
      const target = await resolveStepTarget(tabId, step);
      const clickCount = op === "dblclick" ? 2 : Number(step.clickCount) || 1;
      await dispatchHumanClick(tabId, target.x, target.y, {
        button: step.button || "left",
        clickCount,
        human
      });
      stepsResults.push({ step: i, op, ok: true, x: target.x, y: target.y });
    } else if (op === "hover" || op === "move") {
      const target = await resolveStepTarget(tabId, step);
      await dispatchHumanMove(tabId, target.x, target.y, human);
      stepsResults.push({ step: i, op, ok: true, x: target.x, y: target.y });
    } else if (op === "type" || op === "fill") {
      if (step.ref !== undefined || step.x !== undefined || step.selector || step.textTarget) {
        const target = await resolveStepTarget(tabId, {
          ref: step.ref,
          x: step.x,
          y: step.y,
          selector: step.selector,
          text: step.textTarget
        });
        await dispatchHumanClick(tabId, target.x, target.y, { human });
        await sleep(60);
      }
      const val = step.value !== undefined ? step.value : step.text;
      await dispatchHumanType(tabId, val, {
        clear: Boolean(step.clear),
        pressEnter: Boolean(step.pressEnter || step.enter),
        human
      });
      stepsResults.push({ step: i, op, ok: true, length: String(val ?? "").length });
    } else if (op === "key" || op === "press") {
      await dispatchKey(tabId, step.key || step.value);
      stepsResults.push({ step: i, op, ok: true, key: step.key || step.value });
    } else if (op === "scroll") {
      let sx = step.x;
      let sy = step.y;
      if ((sx === undefined || sy === undefined) && (step.ref !== undefined || step.selector)) {
        const target = await resolveStepTarget(tabId, step);
        sx = target.x;
        sy = target.y;
      }
      await dispatchScroll(tabId, sx, sy, step.deltaY ?? step.dy ?? 400, step.deltaX ?? step.dx ?? 0, human);
      stepsResults.push({ step: i, op, ok: true });
    } else if (op === "upload") {
      const up = await dispatchUpload(tabId, step);
      stepsResults.push({ step: i, op, ok: true, ...up });
    } else if (op === "wait") {
      const ms = Math.max(0, Math.min(30000, Number(step.ms ?? step.durationMs ?? 500)));
      await sleep(ms);
      stepsResults.push({ step: i, op, ok: true, ms });
    } else if (op === "settle") {
      const sr = await settleTab(tabId, { quietMs: step.quietMs, timeoutMs: step.timeoutMs });
      stepsResults.push({ step: i, op, ok: true, ...sr });
    } else if (op === "navigate" || op === "goto") {
      await sendCdp(tabId, "Page.navigate", { url: String(step.url || "") });
      await waitForTabComplete(tabId, 20000);
      stepsResults.push({ step: i, op, ok: true, url: step.url });
    } else if (op === "evaluate") {
      const ev = await actionEvaluate({ tabId, script: String(step.script || "") });
      stepsResults.push({ step: i, op, ok: true, result: ev.result });
    } else {
      throw new Error(`未知 act step op: ${op}`);
    }

    if (step.waitMs > 0) {
      await sleep(Math.min(10000, Number(step.waitMs)));
    }
  }

  let settleInfo = null;
  if (!pausedAbort && params.settle !== false && steps.length > 0) {
    settleInfo = await settleTab(tabId, {
      quietMs: params.quietMs || 180,
      timeoutMs: params.settleTimeoutMs || 2500
    });
  }

  let obs = null;
  if (params.observe !== false) {
    obs = await actionObserve(tabId, {
      screenshot: params.screenshot !== false,
      som: params.som !== false,
      maxElements: params.maxElements || params.max_elements || 80,
      maxWidth: params.maxWidth || params.max_width || 1280,
      quality: params.quality || 72
    });
  }

  let tabMeta = null;
  if (!obs) {
    try {
      const t = await chrome.tabs.get(tabId);
      tabMeta = { url: t.url || "", title: t.title || "" };
    } catch (_) {
      tabMeta = { url: "", title: "" };
    }
  }

  return {
    tabId,
    url: obs?.url ?? tabMeta?.url ?? "",
    title: obs?.title ?? tabMeta?.title ?? "",
    paused: Boolean(st.paused || pausedAbort),
    completedSteps: stepsResults.length,
    totalSteps: steps.length,
    stepsResults,
    settle: settleInfo,
    alerts: obs?.alerts || [],
    elements: obs?.elements || [],
    screenshotBase64: obs?.screenshotBase64 || null,
    mimeType: obs?.mimeType || null,
    timingMs: Date.now() - startMs
  };
}

/**
 * 15. query_tabs: 列出 Chrome 当前所有打开的标签页（含是否已受 AI 托管）
 */
async function actionQueryTabs() {
  const all = await chrome.tabs.query({});
  return {
    tabs: (all || []).map((t) => ({
      tabId: t.id,
      windowId: t.windowId,
      active: Boolean(t.active),
      title: t.title || "",
      url: t.url || t.pendingUrl || "",
      groupId: typeof t.groupId === "number" ? t.groupId : -1,
      managed: managedTabs.has(t.id)
    }))
  };
}

/**
 * 16. attach_tab: 将用户已打开的标签页收编进紫色 AI 分组并挂载零卡顿 HUD 与 CDP
 */
async function actionAttachTab(params = {}) {
  const tabId = Number(params.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new Error("attach_tab 需要有效的 tabId");
  }
  const tab = await chrome.tabs.get(tabId);
  if (!tab) throw new Error(`标签页 ${tabId} 不存在`);

  markInFlight(tabId);
  try {
    if (params.activate !== false) {
      await focusTab(tabId, tab.windowId);
    }
    const groupId = await ensureAiGroupForTab(tab, params.groupTitle || params.group_title, params.groupColor);
    await ensureDebuggerAttached(tabId, { ensureHudBar: true });
    await updateHud(tabId, { mode: "working", text: params.hudText || "🤖 AI 已接管当前标签页" });

    const now = Date.now();
    const existing = managedTabs.get(tabId);
    const rec = {
      tabId,
      groupId: typeof groupId === "number" ? groupId : tab.groupId ?? null,
      windowId: tab.windowId,
      url: tab.url || tab.pendingUrl || "",
      createdAt: existing?.createdAt || now,
      lastUsedAt: now
    };
    managedTabs.set(tabId, rec);
    await commitRegistry({ immediate: true });

    let obs = null;
    if (params.observe !== false) {
      obs = await actionObserve(tabId, {
        screenshot: params.screenshot !== false,
        som: params.som !== false,
        maxElements: params.maxElements || 80,
        maxWidth: params.maxWidth || 1280,
        quality: params.quality || 72
      });
    }

    return {
      ...rec,
      title: obs?.title || tab.title || "",
      attached: true,
      alerts: obs?.alerts || [],
      elements: obs?.elements || [],
      screenshotBase64: obs?.screenshotBase64 || null,
      mimeType: obs?.mimeType || null
    };
  } finally {
    unmarkInFlight(tabId);
  }
}

/**
 * 17. upload: 独立触发点击 + Page.fileChooserOpened 拦截注入
 */
async function actionUpload(params = {}) {
  const tabId = params.tabId;
  ensureTabManaged(tabId);
  await ensureDebuggerAttached(tabId);
  const up = await dispatchUpload(tabId, params);
  if (params.settle !== false) {
    await settleTab(tabId, { quietMs: 200, timeoutMs: 2500 });
  }
  const obs = params.observe !== false ? await actionObserve(tabId, params) : null;
  return { tabId, ...up, ...(obs || {}) };
}

/**
 * 18. wait_download: 等待浏览器下载完成（可选先点击触发元素）
 */
async function actionWaitDownload(params = {}) {
  const timeoutMs = Math.max(2000, Math.min(180000, Number(params.timeoutMs) || 60000));
  const tabId = params.tabId;
  if (tabId) {
    ensureTabManaged(tabId);
    await ensureDebuggerAttached(tabId);
  }

  const result = await new Promise((resolve, reject) => {
    let targetDownloadId = null;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.downloads.onChanged.removeListener(onChanged);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`等待下载超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    const onCreated = (item) => {
      if (targetDownloadId === null && item && typeof item.id === "number") {
        targetDownloadId = item.id;
      }
    };

    const onChanged = async (delta) => {
      if (!delta || settled) return;
      if (targetDownloadId !== null && delta.id !== targetDownloadId) return;
      if (delta.state?.current === "complete") {
        settled = true;
        cleanup();
        try {
          const items = await chrome.downloads.search({ id: delta.id });
          const item = items?.[0] || {};
          resolve({
            id: delta.id,
            filename: item.filename || "",
            url: item.finalUrl || item.url || "",
            fileSize: item.fileSize ?? -1,
            mime: item.mime || ""
          });
        } catch (e) {
          resolve({ id: delta.id, filename: "", url: "" });
        }
      } else if (delta.state?.current === "interrupted") {
        settled = true;
        cleanup();
        reject(new Error(`下载中断: ${delta.error?.current || "unknown"}`));
      }
    };

    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);

    if (tabId && (params.ref !== undefined || params.x !== undefined || params.selector || params.text)) {
      resolveStepTarget(tabId, params)
        .then((target) => dispatchHumanClick(tabId, target.x, target.y, { human: params.human !== false }))
        .catch((err) => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        });
    }
  });

  return result;
}

/**
 * 19. fetch_media: 页面上下文携带登录态 fetch 媒体资源并返回 base64
 */
async function actionFetchMedia({ tabId, url }) {
  ensureTabManaged(tabId);
  await ensureDebuggerAttached(tabId);
  if (!url) throw new Error("fetch_media 需要 url 参数");

  const res = await sendCdp(tabId, "Runtime.evaluate", {
    expression: `(async () => {
      const resp = await fetch(${JSON.stringify(String(url))}, { credentials: 'include' });
      if (!resp.ok) return { ok: false, status: resp.status };
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const chunk = 0x8000;
      let bin = '';
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return {
        ok: true,
        contentType: resp.headers.get('content-type') || 'application/octet-stream',
        size: bytes.length,
        base64: btoa(bin)
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  });

  const val = res?.result?.value;
  if (!val || !val.ok) {
    throw new Error(`页面内抓取媒体失败: status=${val?.status || "unknown"}`);
  }
  return val;
}

/**
 * Wait for a tab to finish loading
 */
function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let resolved = false;

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }, timeoutMs);

    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === "complete") {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          // Brief pause for paint
          setTimeout(resolve, 300);
        }
      }
    };

    chrome.tabs.onUpdated.addListener(listener);
  });
}

/**
 * 等待页面就绪：已经 complete 的页直接返回，避免“页面先加载完、监听才挂上”导致白等超时
 */
async function waitForTabReady(tabId, timeoutMs = 15000) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && tab.status === "complete" && !tab.pendingUrl) return;
  } catch (_) {}
  await waitForTabComplete(tabId, timeoutMs);
}

// -------------------------------------------------------------
// EVENT LISTENERS
// -------------------------------------------------------------

// Listen for tab closure or debugger detachment from human user
chrome.tabs.onRemoved.addListener((tabId) => {
  inFlightTabIds.delete(tabId);
  attachedTabs.delete(tabId);
  tabStates.delete(tabId);
  const fcWaiter = fileChooserWaiters.get(tabId);
  if (fcWaiter) {
    fileChooserWaiters.delete(tabId);
    try { fcWaiter.resolve(null); } catch (_) {}
  }
  if (managedTabs.has(tabId)) {
    managedTabs.delete(tabId);
    updateStatus(socket && socket.readyState === WebSocket.OPEN ? "connected" : "disconnected");
    send({ type: "tab_closed", tabId });
    commitRegistry().catch(() => {});
  }
});

// 页面导航后同步登记表里的 URL（保证去重判断用的是真实地址）
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo || !changeInfo.url) return;
  const rec = managedTabs.get(tabId);
  if (!rec) return;
  rec.url = changeInfo.url;
  commitRegistry().catch(() => {});
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source?.tabId;
  if (typeof tabId === "number") {
    attachedTabs.delete(tabId);
    tabStates.delete(tabId);
    const fcWaiter = fileChooserWaiters.get(tabId);
    if (fcWaiter) {
      fileChooserWaiters.delete(tabId);
      try { fcWaiter.resolve(null); } catch (_) {}
    }
  }
  console.log(`[Bridge] Debugger detached for tab ${tabId}:`, reason);
  send({ type: "debugger_detached", tabId, reason });
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;
  const st = tabStates.get(tabId);

  if (method === "Runtime.bindingCalled" && params?.name === HUD_BINDING) {
    try {
      const payload = JSON.parse(params.payload || "{}");
      if (payload.type === "pause_requested") {
        if (st) st.paused = true;
        await updateHud(tabId, { mode: "paused", text: "已暂停 · 人工接管中", reason: "" });
        send({ type: "human_takeover", tabId, source: "hud_or_esc" });
      } else if (payload.type === "resume_requested") {
        if (st) st.paused = false;
        await updateHud(tabId, { mode: "working", text: st?.hudText || "🤖 AI 操作中…", reason: "" });
        send({ type: "human_resumed", tabId });
      }
    } catch (_) {}
    return;
  }

  if (method === "Page.fileChooserOpened") {
    const waiter = fileChooserWaiters.get(tabId);
    if (waiter) {
      fileChooserWaiters.delete(tabId);
      waiter.resolve({ backendNodeId: params?.backendNodeId, mode: params?.mode || "selectSingle" });
    }
    return;
  }

  if (method === "Page.javascriptDialogOpening") {
    const accept = params?.type === "beforeunload";
    sendCdp(tabId, "Page.handleJavaScriptDialog", { accept, promptText: "" }).catch(() => {});
    return;
  }

  if (st) {
    if (method === "Page.frameStartedNavigating") {
      st.loading = true;
      st.lastNavTs = Date.now();
    } else if (method === "Page.frameStoppedLoading" || method === "Page.loadEventFired") {
      st.loading = false;
    } else if (method === "Page.navigatedWithinDocument") {
      st.lastNavTs = Date.now();
    }
  }
});

// 扩展内部页面（popup）请求：复用与 Host 完全相同的 action 实现，
// 避免 popup 再走“按标题查分组逐个删”的旧逻辑（组标题不一致时会漏删）。
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  const type = message.type;
  const known =
    type === "bridge_cleanup_tabs" ||
    type === "bridge_close_all_tabs" ||
    type === "bridge_list_tabs" ||
    type === "bridge_get_profile" ||
    type === "bridge_update_profile" ||
    type === "dsh_cleanup_tabs" ||
    type === "dsh_close_all_tabs" ||
    type === "dsh_list_tabs";
  if (!known) return false;

  (async () => {
    try {
      if (type === "bridge_get_profile") {
        const identity = await ensureProfileIdentity();
        sendResponse({ ok: true, ...identity });
        return;
      }
      if (type === "bridge_update_profile") {
        await ensureProfileIdentity();
        const profileName = String(message.profileName || "").trim();
        config.profileName = profileName;
        await chrome.storage.local.set({ profileName });
        send({
          type: "profile_update",
          profileId: config.profileId,
          profileName: config.profileName
        });
        sendResponse({ ok: true, profileId: config.profileId, profileName: config.profileName });
        return;
      }
      await restoreRegistry();
      if (type === "bridge_list_tabs" || type === "dsh_list_tabs") {
        sendResponse({ ok: true, tabs: listTabsSnapshot() });
        return;
      }
      const result = await actionCleanupTabs({
        all:
          type === "bridge_close_all_tabs" || type === "dsh_close_all_tabs"
            ? true
            : message.all === true,
        maxIdleMs: message.maxIdleMs,
        keepTabId: message.keepTabId
      });
      sendResponse({ ok: true, closed: result.closed, kept: result.kept });
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();

  return true; // 异步 sendResponse
});

// Alarm listener to keep SW alive + 空闲巡检（每 30 秒）
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "bridge_keepalive") {
    try {
      chrome.storage.local.get(["wsUrl"], (cfg) => {
        const url = (cfg && cfg.wsUrl) || config.wsUrl || DEFAULT_WS_URL;
        if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
          connect(url);
        }
      });
    } catch (e) {
      console.warn("[Bridge] 重连检查失败:", e);
    }

    // 空闲回收 + 历史分组归一
    maintenanceTick().catch(() => {});
  }
});

// 浏览器启动后做一次维护（清理上次会话遗留的空闲 AI 页）
try {
  chrome.runtime.onStartup.addListener(() => {
    maintenanceTick().catch(() => {});
  });
} catch (_) {}

// Run initialization
init();
