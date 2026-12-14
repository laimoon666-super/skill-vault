const DEFAULT_API_BASE = "http://127.0.0.1:17899";

let cachedLocalCreds = null;
const knownStatuses = new Map();
let pollTimer = null;

async function getCreds() {
  if (!cachedLocalCreds) {
    try {
      const resp = await fetch(chrome.runtime.getURL("local_token.json"));
      if (resp.ok) {
        cachedLocalCreds = await resp.json();
      }
    } catch (_) {
      cachedLocalCreds = {};
    }
  }
  const stored = await chrome.storage.local.get(["api_base", "auth_token", "default_quality"]);
  return {
    apiBase: (stored.api_base || cachedLocalCreds?.api_base || DEFAULT_API_BASE).replace(/\/+$/, ""),
    authToken: stored.auth_token || cachedLocalCreds?.auth_token || "",
    defaultQuality: stored.default_quality || "best"
  };
}

async function apiFetch(path, options = {}) {
  const { apiBase, authToken } = await getCreds();
  const headers = new Headers(options.headers || {});
  if (authToken) {
    headers.set("X-Auth-Token", authToken);
  }
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  let resp;
  try {
    resp = await fetch(`${apiBase}${path}`, { ...options, headers });
  } catch (err) {
    throw new Error("无法连接本机下载伴侣（127.0.0.1:17899 未运行）");
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function cookieDomainsForHost(hostname) {
  const h = (hostname || "").toLowerCase();
  if (h.endsWith("youtube.com") || h === "youtu.be") {
    return ["youtube.com", "google.com"];
  }
  if (h.endsWith("bilibili.com") || h === "b23.tv") {
    return ["bilibili.com"];
  }
  if (h.endsWith("tiktok.com")) {
    return ["tiktok.com"];
  }
  if (h.endsWith("douyin.com") || h.endsWith("iesdouyin.com")) {
    return ["douyin.com"];
  }
  if (h.endsWith("x.com") || h.endsWith("twitter.com")) {
    return ["x.com", "twitter.com"];
  }
  if (h.endsWith("xiaohongshu.com")) {
    return ["xiaohongshu.com"];
  }
  const parts = h.split(".");
  if (parts.length >= 2) {
    return [parts.slice(-2).join(".")];
  }
  return h ? [h] : [];
}

async function collectCookiesNetscape(pageUrl) {
  let hostname = "";
  try {
    hostname = new URL(pageUrl).hostname;
  } catch (_) {
    return "";
  }
  const domains = cookieDomainsForHost(hostname);
  if (!domains.length) return "";

  const seen = new Set();
  const lines = ["# Netscape HTTP Cookie File"];
  for (const domain of domains) {
    let cookies = [];
    try {
      cookies = await chrome.cookies.getAll({ domain });
    } catch (_) {
      cookies = [];
    }
    for (const c of cookies) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const includeSubdomains = c.domain.startsWith(".") ? "TRUE" : "FALSE";
      const secure = c.secure ? "TRUE" : "FALSE";
      const exp = c.expirationDate ? Math.floor(c.expirationDate) : 0;
      const val = String(c.value || "").replace(/[\r\n\t]/g, "");
      const name = String(c.name || "").replace(/[\r\n\t]/g, "");
      lines.push(`${c.domain}\t${includeSubdomains}\t${c.path}\t${secure}\t${exp}\t${name}\t${val}`);
    }
  }
  return lines.length > 1 ? lines.join("\n") + "\n" : "";
}

function ensureNotifierPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      const res = await apiFetch("/api/tasks");
      const tasks = res.tasks || [];
      let hasActive = false;
      for (const t of tasks) {
        const prev = knownStatuses.get(t.id);
        knownStatuses.set(t.id, t.status);
        if (t.status === "queued" || t.status === "downloading" || t.status === "merging") {
          hasActive = true;
        } else if (prev && (prev === "queued" || prev === "downloading" || prev === "merging")) {
          if (t.status === "finished") {
            chrome.notifications.create(`lvd-done-${t.id}`, {
              type: "basic",
              iconUrl: "icons/icon128.png",
              title: "视频下载完成",
              message: t.filename || t.title || "已保存至本地目录"
            });
          } else if (t.status === "error") {
            chrome.notifications.create(`lvd-err-${t.id}`, {
              type: "basic",
              iconUrl: "icons/icon128.png",
              title: "视频下载失败",
              message: t.error || t.title || "请打开弹窗查看详情"
            });
          }
        }
      }
      if (!hasActive) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    } catch (_) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }, 2000);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case "GET_HEALTH": {
        const res = await apiFetch("/api/health");
        return res;
      }
      case "START_DOWNLOAD": {
        const url = String(msg.url || sender?.tab?.url || "").trim();
        const title = String(msg.title || sender?.tab?.title || "").trim();
        const creds = await getCreds();
        const quality = msg.quality || creds.defaultQuality || "best";
        const cookiesNetscape = await collectCookiesNetscape(url);
        const res = await apiFetch("/api/download", {
          method: "POST",
          body: JSON.stringify({
            url,
            title,
            quality,
            cookies_netscape: cookiesNetscape,
            allow_playlist: Boolean(msg.allow_playlist)
          })
        });
        if (res.task?.id) {
          knownStatuses.set(res.task.id, res.task.status);
        }
        ensureNotifierPolling();
        return res;
      }
      case "GET_TASKS": {
        return await apiFetch("/api/tasks");
      }
      case "CANCEL_TASK": {
        return await apiFetch("/api/tasks/cancel", {
          method: "POST",
          body: JSON.stringify({ id: msg.id })
        });
      }
      case "CLEAR_TASKS": {
        return await apiFetch("/api/tasks/clear", {
          method: "POST",
          body: JSON.stringify({})
        });
      }
      case "OPEN_FOLDER": {
        return await apiFetch("/api/open-folder", {
          method: "POST",
          body: JSON.stringify({ filepath: msg.filepath || "" })
        });
      }
      case "GET_CONFIG": {
        return await apiFetch("/api/config");
      }
      case "SAVE_CONFIG": {
        return await apiFetch("/api/config", {
          method: "POST",
          body: JSON.stringify(msg.config || {})
        });
      }
      case "UPDATE_YTDLP": {
        return await apiFetch("/api/update-ytdlp", {
          method: "POST",
          body: JSON.stringify({})
        });
      }
      case "GET_LOCAL_PREFS": {
        return await getCreds();
      }
      default:
        throw new Error(`Unknown message type: ${msg?.type}`);
    }
  })()
    .then((data) => sendResponse({ ok: true, ...data }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
