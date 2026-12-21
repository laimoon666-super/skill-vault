document.addEventListener("DOMContentLoaded", async () => {
  const statusBadge = document.getElementById("statusBadge");
  const profileNameInput = document.getElementById("profileNameInput");
  const saveProfileNameBtn = document.getElementById("saveProfileNameBtn");
  const profileIdValue = document.getElementById("profileIdValue");
  const wsUrlInput = document.getElementById("wsUrlInput");
  const activeTabsCount = document.getElementById("activeTabsCount");
  const tabsList = document.getElementById("tabsList");
  const reconnectBtn = document.getElementById("reconnectBtn");
  const cleanupBtn = document.getElementById("cleanupBtn");
  let savedTipTimer = null;

  // 读取 AI 标签页清单：优先用 background 的登记表（含收养的历史页），失败时回退按分组查询
  async function fetchAiTabs() {
    try {
      const res = await chrome.runtime.sendMessage({ type: "bridge_list_tabs" });
      if (res && res.ok && Array.isArray(res.tabs)) {
        const list = [];
        for (const item of res.tabs) {
          try {
            const live = await chrome.tabs.get(item.tabId);
            list.push({ id: item.tabId, title: live.title, url: live.url || item.url });
          } catch (_) {
            // 已失效的登记项跳过（background 下次巡检会清掉）
          }
        }
        return list;
      }
    } catch (e) {
      console.warn("[Popup] 读取 AI 标签页登记表失败，回退按分组查询:", e);
    }

    const groups = await chrome.tabGroups.query({ title: "🤖 AI 代操作进行中 (请勿手动干扰)" });
    let tabs = [];
    for (const group of groups) {
      tabs = tabs.concat(await chrome.tabs.query({ groupId: group.id }));
    }
    return tabs.map((tab) => ({ id: tab.id, title: tab.title, url: tab.url }));
  }

  // Load saved state
  async function refreshUI() {
    const data = await chrome.storage.local.get(["wsUrl", "connectionState", "profileId", "profileName"]);
    let profileId = String(data.profileId || "").trim();
    let profileName = String(data.profileName || "").trim();

    if (!profileId) {
      try {
        const res = await chrome.runtime.sendMessage({ type: "bridge_get_profile" });
        if (res && res.ok) {
          profileId = String(res.profileId || "").trim();
          if (typeof res.profileName === "string") profileName = res.profileName.trim();
        }
      } catch (_) {}
    }

    profileIdValue.innerText = profileId || "-";
    if (document.activeElement !== profileNameInput) {
      profileNameInput.value = profileName;
    }

    const wsUrl = data.wsUrl || "ws://127.0.0.1:18999";
    if (document.activeElement !== wsUrlInput) {
      wsUrlInput.value = wsUrl;
    }

    const state = data.connectionState || "disconnected";
    statusBadge.className = `badge ${state}`;
    if (state === "connected") {
      statusBadge.innerText = "● 已连接";
    } else if (state === "connecting") {
      statusBadge.innerText = "○ 连接中...";
    } else {
      statusBadge.innerText = "✕ 未连接";
    }

    // AI 标签页清单以 background 登记表为准（一个紫色分组 + 最多 3 个页）
    const tabs = await fetchAiTabs().catch(() => []);
    activeTabsCount.innerText = `${tabs.length} 个`;

    if (tabs.length === 0) {
      tabsList.innerHTML = '<div class="empty-tip">暂无正在代操作的标签页</div>';
    } else {
      tabsList.innerHTML = "";
      tabs.forEach((tab) => {
        const item = document.createElement("div");
        item.className = "tab-item";
        item.innerHTML = `
          <span class="tab-title" title="${tab.url}">${tab.title || tab.url}</span>
          <button class="tab-close" data-id="${tab.id}" title="关闭此标签">✕</button>
        `;
        tabsList.appendChild(item);
      });

      // Bind close button
      tabsList.querySelectorAll(".tab-close").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          const tabId = parseInt(e.target.dataset.id, 10);
          try {
            await chrome.debugger.detach({ tabId });
          } catch (_) {}
          try {
            await chrome.tabs.remove(tabId);
          } catch (_) {}
          refreshUI();
        });
      });
    }
  }

  // Save profile name and push live update to relay
  async function saveProfileName() {
    const profileName = profileNameInput.value.trim();
    await chrome.storage.local.set({ profileName });
    try {
      await chrome.runtime.sendMessage({ type: "bridge_update_profile", profileName });
    } catch (_) {}

    if (savedTipTimer) clearTimeout(savedTipTimer);
    saveProfileNameBtn.classList.add("saved");
    saveProfileNameBtn.innerText = "已保存";
    savedTipTimer = setTimeout(() => {
      saveProfileNameBtn.classList.remove("saved");
      saveProfileNameBtn.innerText = "保存";
      savedTipTimer = null;
    }, 1500);
  }

  saveProfileNameBtn.addEventListener("click", saveProfileName);
  profileNameInput.addEventListener("change", saveProfileName);
  profileNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveProfileName();
    }
  });

  // Save WS url on blur/change
  wsUrlInput.addEventListener("change", async () => {
    const val = wsUrlInput.value.trim();
    if (val) {
      await chrome.storage.local.set({ wsUrl: val });
    }
  });

  // Reconnect button
  reconnectBtn.addEventListener("click", async () => {
    const val = wsUrlInput.value.trim();
    const profileName = profileNameInput.value.trim();
    await chrome.storage.local.set({ wsUrl: val, profileName });
    statusBadge.className = "badge connecting";
    statusBadge.innerText = "○ 连接中...";

    // Reload extension background or ping service worker
    chrome.runtime.reload();
    setTimeout(refreshUI, 1000);
  });

  // Cleanup all AI tabs：统一走 background 的 close_all_tabs action
  // （登记表驱动 + detach debugger，不再“按标题查分组逐个删”，避免组标题不一致时漏删）
  cleanupBtn.addEventListener("click", async () => {
    const originalText = cleanupBtn.innerText;
    cleanupBtn.disabled = true;
    cleanupBtn.innerText = "清理中...";
    try {
      const res = await chrome.runtime.sendMessage({ type: "bridge_close_all_tabs" });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || "后台未响应（Service Worker 可能正在重启，请重试）");
      }
      console.log("[Popup] 已关闭 AI 标签页:", res.closed);
    } catch (e) {
      console.warn("[Popup] 清理全部失败:", e);
    } finally {
      cleanupBtn.disabled = false;
      cleanupBtn.innerText = originalText;
      refreshUI();
    }
  });

  // Initial refresh and listen to storage updates
  refreshUI();
  chrome.storage.onChanged.addListener(refreshUI);
});
