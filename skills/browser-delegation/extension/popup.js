const badge = document.getElementById("status-badge");
const dot = document.getElementById("status-dot");
const text = document.getElementById("status-text");
const versionTag = document.getElementById("version-tag");
const attachedCountEl = document.getElementById("attached-count");
const blockedCountEl = document.getElementById("blocked-count");
const reconnectBtn = document.getElementById("reconnect-btn");
const stopAllBtn = document.getElementById("stop-all-btn");

function renderStatus(res) {
  if (!res || !res.ok) {
    badge.className = "badge badge-off";
    dot.className = "dot dot-off";
    text.innerText = "状态未知";
    return;
  }

  if (res.version) {
    versionTag.innerText = `v${res.version}`;
  }
  if (res.connected) {
    badge.className = "badge badge-on";
    dot.className = "dot dot-on";
    text.innerText = "已连接服务";
  } else {
    badge.className = "badge badge-off";
    dot.className = "dot dot-off";
    text.innerText = "未连接 (待命)";
  }

  const attachedCount = Number(res.attachedCount || 0);
  const blockedCount = Number(res.blockedCount || 0);
  attachedCountEl.innerText = String(attachedCount);
  blockedCountEl.innerText = String(blockedCount);
  stopAllBtn.style.display = attachedCount > 0 ? "block" : "none";
}

function updateStatus() {
  chrome.runtime.sendMessage({ action: "get_status" }, (res) => {
    if (chrome.runtime.lastError) {
      renderStatus(null);
      return;
    }
    renderStatus(res);
  });
}

reconnectBtn.addEventListener("click", () => {
  text.innerText = "正在检查...";
  chrome.runtime.sendMessage({ action: "reconnect" }, () => {
    setTimeout(updateStatus, 400);
  });
});

stopAllBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ action: "stop_all" }, () => {
    setTimeout(updateStatus, 200);
  });
});

updateStatus();
