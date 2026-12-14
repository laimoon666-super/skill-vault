const $ = (sel) => document.querySelector(sel);

let currentTabTitle = "";
let showingSettings = false;
let pollHandle = null;

function sendMsg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: "无响应" });
      }
    });
  });
}

function setHint(text, isErr = false) {
  const el = $("#msg-hint");
  el.textContent = text || "";
  el.className = isErr ? "hint err" : "hint";
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusText(t) {
  const route = t.route === "proxy" ? "代理" : "直连";
  if (t.status === "queued") return `${route} · 排队中`;
  if (t.status === "downloading") {
    const parts = [route, `${Math.round(t.percent || 0)}%`];
    if (t.speed) parts.push(t.speed);
    if (t.eta) parts.push(`剩余 ${t.eta}`);
    return parts.join(" · ");
  }
  if (t.status === "merging") return `${route} · 合并封装中...`;
  if (t.status === "finished") return `${route} · 已完成 ${t.size ? `(${t.size})` : ""}`;
  if (t.status === "cancelled") return "已取消";
  return t.error || "下载失败";
}

function renderTasks(tasks) {
  const list = $("#task-list");
  if (!tasks || !tasks.length) {
    list.innerHTML = '<div class="empty">暂无任务，打开视频页面点一键下载即可</div>';
    return;
  }
  list.innerHTML = tasks
    .map((t) => {
      const pct = Math.min(100, Math.max(0, t.percent || 0));
      const fillClass = t.status === "finished" ? "done" : t.status === "error" ? "err" : "";
      const active = t.status === "queued" || t.status === "downloading" || t.status === "merging";
      const actions = [];
      if (active) {
        actions.push(`<button type="button" class="link-btn" data-cancel="${escapeHtml(t.id)}">取消</button>`);
      }
      if (t.status === "finished") {
        actions.push(`<button type="button" class="link-btn" data-open="${escapeHtml(t.filepath || "")}">打开文件位置</button>`);
      }
      return `
        <div class="task-card">
          <div class="task-title" title="${escapeHtml(t.title || t.url)}">${escapeHtml(t.filename || t.title || t.url)}</div>
          <div class="task-meta">
            <span>${escapeHtml(statusText(t))}</span>
            <span>${escapeHtml(t.quality || "")}</span>
          </div>
          <div class="progress-bar"><div class="progress-fill ${fillClass}" style="width:${pct}%"></div></div>
          ${actions.length ? `<div class="task-actions">${actions.join("")}</div>` : ""}
        </div>
      `;
    })
    .join("");
}

async function refreshHealth() {
  const dot = $("#status-dot");
  const badge = $("#proxy-badge");
  const res = await sendMsg({ type: "GET_HEALTH" });
  if (!res.ok) {
    dot.className = "status-dot offline";
    badge.textContent = "伴侣未运行";
    setHint("请先运行 scripts\\start.bat 启动本地下载伴侣", true);
    return false;
  }
  dot.className = "status-dot online";
  badge.textContent = res.proxy_detected ? `分流就绪` : "直连模式";
  if (res.default_quality && !showingSettings) {
    $("#quality-select").value = res.default_quality;
  }
  return true;
}

async function refreshTasks() {
  const res = await sendMsg({ type: "GET_TASKS" });
  if (res.ok) {
    renderTasks(res.tasks || []);
  }
}

async function loadSettings() {
  const [cfgRes, healthRes] = await Promise.all([
    sendMsg({ type: "GET_CONFIG" }),
    sendMsg({ type: "GET_HEALTH" })
  ]);
  if (cfgRes.ok && cfgRes.config) {
    $("#cfg-dir").value = cfgRes.config.download_dir || "";
    $("#cfg-proxy-mode").value = cfgRes.config.proxy_mode || "auto";
    $("#cfg-proxy-url").value = cfgRes.config.proxy_url || "auto";
    $("#cfg-quality").value = cfgRes.config.default_quality || "best";
  }
  if (healthRes.ok) {
    $("#meta-info").textContent =
      `yt-dlp: ${healthRes.ytdlp_version} | FFmpeg: ${healthRes.ffmpeg_found ? "已就绪" : "缺失"} | 探测代理: ${healthRes.proxy_detected || "无"}`;
  }
}

async function init() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs?.[0];
    if (tab?.url && (tab.url.startsWith("http://") || tab.url.startsWith("https://"))) {
      $("#url-input").value = tab.url;
      currentTabTitle = tab.title || "";
    }
  });

  await refreshHealth();
  await refreshTasks();
  pollHandle = setInterval(refreshTasks, 1000);

  $("#btn-download").addEventListener("click", async () => {
    const url = $("#url-input").value.trim();
    if (!url) {
      setHint("请输入或打开一个视频链接", true);
      return;
    }
    setHint("正在提取浏览器登录态并提交任务...");
    const res = await sendMsg({
      type: "START_DOWNLOAD",
      url,
      title: currentTabTitle,
      quality: $("#quality-select").value
    });
    if (!res.ok) {
      setHint(res.error || "提交失败", true);
    } else {
      setHint("已加入本机下载队列");
      refreshTasks();
    }
  });

  $("#btn-clear").addEventListener("click", async () => {
    await sendMsg({ type: "CLEAR_TASKS" });
    refreshTasks();
  });

  $("#btn-open-dir").addEventListener("click", () => {
    sendMsg({ type: "OPEN_FOLDER", filepath: "" });
  });

  $("#task-list").addEventListener("click", async (e) => {
    const cancelBtn = e.target.closest("[data-cancel]");
    if (cancelBtn) {
      await sendMsg({ type: "CANCEL_TASK", id: cancelBtn.getAttribute("data-cancel") });
      refreshTasks();
      return;
    }
    const openBtn = e.target.closest("[data-open]");
    if (openBtn) {
      await sendMsg({ type: "OPEN_FOLDER", filepath: openBtn.getAttribute("data-open") });
    }
  });

  $("#btn-toggle-settings").addEventListener("click", async () => {
    showingSettings = !showingSettings;
    $("#view-main").hidden = showingSettings;
    $("#view-settings").hidden = !showingSettings;
    if (showingSettings) {
      await loadSettings();
    }
  });

  $("#btn-save-cfg").addEventListener("click", async () => {
    const res = await sendMsg({
      type: "SAVE_CONFIG",
      config: {
        download_dir: $("#cfg-dir").value.trim(),
        proxy_mode: $("#cfg-proxy-mode").value,
        proxy_url: $("#cfg-proxy-url").value.trim() || "auto",
        default_quality: $("#cfg-quality").value
      }
    });
    $("#cfg-hint").textContent = res.ok ? "设置已保存" : `保存失败: ${res.error}`;
  });

  $("#btn-update-ytdlp").addEventListener("click", async () => {
    $("#cfg-hint").textContent = "正在升级 yt-dlp，请稍候...";
    const res = await sendMsg({ type: "UPDATE_YTDLP" });
    $("#cfg-hint").textContent = res.ok
      ? `升级完成: ${res.ytdlp_version}`
      : `升级失败: ${res.error}`;
    loadSettings();
  });
}

window.addEventListener("unload", () => {
  if (pollHandle) clearInterval(pollHandle);
});

init();
