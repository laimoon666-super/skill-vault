(() => {
  if (window.__lvdInjected) return;
  window.__lvdInjected = true;

  const ROOT_ID = "lvd-floating-root";
  let hiddenThisTab = false;
  let activeTaskId = null;
  let activeFilepath = "";
  let statusTimer = null;
  let lastHref = location.href;

  function isVideoPage(urlStr) {
    let u;
    try {
      u = new URL(urlStr);
    } catch (_) {
      return false;
    }
    const h = u.hostname.toLowerCase();
    const p = u.pathname;
    if (h.endsWith("youtube.com")) {
      return p === "/watch" || p.startsWith("/shorts/");
    }
    if (h.endsWith("bilibili.com")) {
      return p.startsWith("/video/") || p.startsWith("/bangumi/play/");
    }
    if (h.endsWith("tiktok.com")) {
      return /\/@[^/]+\/video\/\d+/.test(p) || p.startsWith("/t/");
    }
    if (h.endsWith("douyin.com")) {
      return p.startsWith("/video/") || u.searchParams.has("modal_id");
    }
    if (h.endsWith("x.com") || h.endsWith("twitter.com")) {
      return /\/status\/\d+/.test(p);
    }
    if (h.endsWith("xiaohongshu.com")) {
      return p.startsWith("/explore/") || p.startsWith("/discovery/item/");
    }
    return false;
  }

  function cleanTitle() {
    return (document.title || "")
      .replace(/ - YouTube$/i, "")
      .replace(/_哔哩哔哩_bilibili$/i, "")
      .trim();
  }

  function ensureUI() {
    if (hiddenThisTab || !isVideoPage(location.href)) {
      removeUI();
      return;
    }
    if (document.getElementById(ROOT_ID)) return;

    const root = document.createElement("div");
    root.id = ROOT_ID;
    root.innerHTML = `
      <div class="lvd-pill" id="lvd-pill">
        <button type="button" class="lvd-main-btn" id="lvd-main-btn" title="自动带当前登录态下载到本地">
          <span class="lvd-icon" id="lvd-icon">⬇</span>
          <span class="lvd-label" id="lvd-label">下载到本地</span>
        </button>
        <button type="button" class="lvd-caret-btn" id="lvd-caret-btn" title="选择清晰度">▾</button>
        <button type="button" class="lvd-close-btn" id="lvd-close-btn" title="本次隐藏（点扩展图标可随时下载）">×</button>
      </div>
      <div class="lvd-menu" id="lvd-menu" hidden>
        <button type="button" data-q="best">🎬 最高画质 (MP4)</button>
        <button type="button" data-q="1080">📺 1080P 高清</button>
        <button type="button" data-q="720">📱 720P 标清</button>
        <button type="button" data-q="audio">🎵 仅音频 (MP3)</button>
      </div>
    `;
    (document.body || document.documentElement).appendChild(root);

    const mainBtn = root.querySelector("#lvd-main-btn");
    const caretBtn = root.querySelector("#lvd-caret-btn");
    const closeBtn = root.querySelector("#lvd-close-btn");
    const menu = root.querySelector("#lvd-menu");

    mainBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (activeFilepath) {
        chrome.runtime.sendMessage({ type: "OPEN_FOLDER", filepath: activeFilepath });
        return;
      }
      triggerDownload(null);
    });

    caretBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
    });

    menu.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-q]");
      if (!btn) return;
      e.stopPropagation();
      menu.hidden = true;
      triggerDownload(btn.getAttribute("data-q"));
    });

    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      hiddenThisTab = true;
      removeUI();
    });

    document.addEventListener(
      "click",
      () => {
        if (menu && !menu.hidden) menu.hidden = true;
      },
      { passive: true }
    );
  }

  function removeUI() {
    const el = document.getElementById(ROOT_ID);
    if (el) el.remove();
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
  }

  function setPillState(stateClass, icon, label) {
    const pill = document.getElementById("lvd-pill");
    const iconEl = document.getElementById("lvd-icon");
    const labelEl = document.getElementById("lvd-label");
    if (!pill || !iconEl || !labelEl) return;
    pill.classList.remove("is-busy", "is-done", "is-error");
    if (stateClass) pill.classList.add(stateClass);
    iconEl.textContent = icon;
    labelEl.textContent = label;
  }

  function triggerDownload(quality) {
    activeFilepath = "";
    setPillState("is-busy", "⏳", "提交中...");
    chrome.runtime.sendMessage(
      {
        type: "START_DOWNLOAD",
        url: location.href,
        title: cleanTitle(),
        quality: quality || undefined
      },
      (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          const msg = resp?.error || chrome.runtime.lastError?.message || "连接失败";
          setPillState("is-error", "⚠", msg.length > 18 ? "伴侣未启动" : msg);
          setTimeout(() => {
            if (!activeTaskId) setPillState("", "⬇", "下载到本地");
          }, 4000);
          return;
        }
        activeTaskId = resp.task?.id || null;
        startPolling();
      }
    );
  }

  function startPolling() {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(() => {
      if (!activeTaskId) {
        clearInterval(statusTimer);
        statusTimer = null;
        return;
      }
      chrome.runtime.sendMessage({ type: "GET_TASKS" }, (resp) => {
        if (!resp || !resp.ok) return;
        const t = (resp.tasks || []).find((x) => x.id === activeTaskId);
        if (!t) return;
        if (t.status === "queued") {
          setPillState("is-busy", "⏳", "排队中...");
        } else if (t.status === "downloading") {
          const pct = Math.round(t.percent || 0);
          setPillState("is-busy", "⬇", `下载中 ${pct}%`);
        } else if (t.status === "merging") {
          setPillState("is-busy", "⚙", "合并封装中...");
        } else if (t.status === "finished") {
          activeFilepath = t.filepath || "";
          setPillState("is-done", "✓", "已保存 · 打开");
          activeTaskId = null;
          clearInterval(statusTimer);
          statusTimer = null;
        } else if (t.status === "error" || t.status === "cancelled") {
          setPillState("is-error", "✕", t.status === "cancelled" ? "已取消" : "失败·点弹窗看原因");
          activeTaskId = null;
          clearInterval(statusTimer);
          statusTimer = null;
          setTimeout(() => setPillState("", "⬇", "下载到本地"), 5000);
        }
      });
    }, 1000);
  }

  function onUrlChange() {
    if (location.href !== lastHref) {
      lastHref = location.href;
      activeTaskId = null;
      activeFilepath = "";
    }
    ensureUI();
  }

  window.addEventListener("yt-navigate-finish", onUrlChange);
  window.addEventListener("popstate", onUrlChange);
  setInterval(onUrlChange, 1200);
  ensureUI();
})();
