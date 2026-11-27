(() => {
  if (window.top !== window) return;

  const GLOBAL_KEY = "__aiBridgeHud";
  const HOST_ID = "__ai_bridge_hud_host__";

  const existing = globalThis[GLOBAL_KEY];
  if (existing && existing.version === 1) {
    existing.remount?.();
    return;
  }
  existing?.dispose?.();

  const CSS = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      width: 100vw;
      height: 100vh;
      margin: 0;
      padding: 0;
      border: 0;
      background: transparent;
      pointer-events: none;
      z-index: 2147483647;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
    }
    :host([popover]) {
      position: fixed;
      inset: 0;
      overflow: visible;
    }
    .root {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 1;
      transition: opacity 0.18s ease;
    }
    .root[data-mode="hidden"] {
      opacity: 0;
      visibility: hidden;
    }
    .frame {
      position: fixed;
      inset: 0;
      pointer-events: none;
      box-sizing: border-box;
      border: 3px solid var(--accent, #7c3aed);
      box-shadow: inset 0 0 14px var(--glow, rgba(124, 58, 237, 0.42));
      transition: border-color 0.2s ease, box-shadow 0.2s ease;
    }
    .root[data-mode="paused"] .frame {
      --accent: #f59e0b;
      --glow: rgba(245, 158, 11, 0.42);
    }
    .pill-wrap {
      position: fixed;
      top: 10px;
      left: 50%;
      transform: translateX(-50%);
      pointer-events: auto;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 6px 12px 6px 12px;
      border-radius: 9999px;
      background: rgba(15, 23, 42, 0.92);
      color: #f8fafc;
      font-size: 12.5px;
      line-height: 18px;
      font-weight: 500;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 10px 25px -5px rgba(15, 23, 42, 0.45), 0 0 12px var(--glow, rgba(124, 58, 237, 0.35));
      backdrop-filter: blur(8px);
      user-select: none;
      max-width: calc(100vw - 32px);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #34d399;
      box-shadow: 0 0 8px rgba(52, 211, 153, 0.8);
      animation: pulse 1.5s ease-in-out infinite;
    }
    .root[data-mode="paused"] .dot {
      background: #fbbf24;
      box-shadow: 0 0 8px rgba(251, 191, 36, 0.85);
      animation: none;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.55; transform: scale(0.85); }
    }
    .label {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 320px;
    }
    .reason {
      color: #fde68a;
      font-size: 12px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 240px;
    }
    .btn {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.1);
      color: #ffffff;
      border-radius: 9999px;
      padding: 3px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .btn:hover {
      background: rgba(255, 255, 255, 0.22);
    }
    .root[data-mode="paused"] .btn {
      background: #7c3aed;
      border-color: #8b5cf6;
    }
    .root[data-mode="paused"] .btn:hover {
      background: #6d28d9;
    }
  `;

  let currentState = { mode: "working", text: "🤖 AI 操作中…", reason: "" };
  let disposed = false;
  const cleanups = [];

  const host = document.createElement("div");
  host.id = HOST_ID;
  host.setAttribute("popover", "manual");

  const shadow = host.attachShadow({ mode: "closed" });
  const styleEl = document.createElement("style");
  styleEl.textContent = CSS;

  const root = document.createElement("div");
  root.className = "root";
  root.dataset.mode = currentState.mode;

  const frame = document.createElement("div");
  frame.className = "frame";

  const pill = document.createElement("div");
  pill.className = "pill-wrap";

  const dot = document.createElement("span");
  dot.className = "dot";

  const label = document.createElement("span");
  label.className = "label";

  const reasonEl = document.createElement("span");
  reasonEl.className = "reason";
  reasonEl.style.display = "none";

  const btn = document.createElement("button");
  btn.className = "btn";
  btn.type = "button";

  pill.append(dot, label, reasonEl, btn);
  root.append(frame, pill);
  shadow.append(styleEl, root);

  function emitSignal(type) {
    try {
      if (typeof globalThis.__aiBridgeSignal === "function") {
        globalThis.__aiBridgeSignal(JSON.stringify({ type }));
      }
    } catch (_) {}
  }

  function render() {
    const mode = currentState.mode || "working";
    root.dataset.mode = mode;

    if (mode === "hidden") {
      host.style.display = "none";
      return;
    }
    host.style.display = "block";

    if (mode === "paused") {
      label.textContent = currentState.text || "人工接管中";
      if (currentState.reason) {
        reasonEl.textContent = `· ${currentState.reason}`;
        reasonEl.style.display = "inline";
      } else {
        reasonEl.style.display = "none";
      }
      btn.textContent = "交还 AI";
    } else {
      label.textContent = currentState.text || "🤖 AI 操作中…";
      reasonEl.style.display = "none";
      btn.textContent = "暂停接管 (Esc)";
    }
  }

  function showTopLayer() {
    if (!host.isConnected) return;
    try {
      if (typeof host.showPopover === "function") {
        if (host.matches(":popover-open")) {
          host.hidePopover();
        }
        host.showPopover();
      }
    } catch (_) {}
  }

  function mount() {
    if (disposed) return;
    const container = document.fullscreenElement || document.documentElement;
    if (!container) return;
    if (host.parentNode !== container) {
      container.appendChild(host);
    }
    showTopLayer();
    render();
  }

  const onBtnClick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (currentState.mode === "paused") {
      setState({ mode: "working", text: "🤖 AI 操作中…", reason: "" });
      emitSignal("resume_requested");
    } else {
      setState({ mode: "paused", text: "已暂停 · 人工接管中", reason: "" });
      emitSignal("pause_requested");
    }
  };
  btn.addEventListener("click", onBtnClick, true);
  cleanups.push(() => btn.removeEventListener("click", onBtnClick, true));

  const onKeyDown = (e) => {
    if (e.key === "Escape" && currentState.mode === "working") {
      setState({ mode: "paused", text: "已暂停 · 人工接管中", reason: "" });
      emitSignal("pause_requested");
    }
  };
  window.addEventListener("keydown", onKeyDown, true);
  cleanups.push(() => window.removeEventListener("keydown", onKeyDown, true));

  const onTopLayerEvent = (e) => {
    if (e.target === host) return;
    if (e.type === "toggle" && e.newState !== "open") return;
    mount();
  };
  document.addEventListener("toggle", onTopLayerEvent, true);
  document.addEventListener("fullscreenchange", onTopLayerEvent, true);
  cleanups.push(() => {
    document.removeEventListener("toggle", onTopLayerEvent, true);
    document.removeEventListener("fullscreenchange", onTopLayerEvent, true);
  });

  const observer = new MutationObserver(() => {
    if (disposed) return;
    if (!host.isConnected || (document.fullscreenElement && host.parentNode !== document.fullscreenElement)) {
      mount();
    }
  });
  observer.observe(document, { childList: true, subtree: true });
  cleanups.push(() => observer.disconnect());

  function setState(next) {
    if (disposed || !next) return false;
    currentState = {
      mode: next.mode ?? currentState.mode,
      text: next.text ?? currentState.text,
      reason: next.reason ?? ""
    };
    mount();
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const fn of cleanups.splice(0)) {
      try { fn(); } catch (_) {}
    }
    try {
      if (host.isConnected && typeof host.hidePopover === "function" && host.matches(":popover-open")) {
        host.hidePopover();
      }
    } catch (_) {}
    try { host.remove(); } catch (_) {}
    if (globalThis[GLOBAL_KEY] === api) {
      delete globalThis[GLOBAL_KEY];
    }
  }

  const api = {
    version: 1,
    setState,
    remount: mount,
    dispose,
    getState: () => ({ ...currentState })
  };

  globalThis[GLOBAL_KEY] = api;
  mount();
})();
