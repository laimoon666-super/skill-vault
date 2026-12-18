(() => {
  if (window.top !== window) return;

  const GLOBAL_KEY = "__ubbHud";
  const HOST_ID = "__ubb_hud_host__";
  const HUD_VERSION = 2;

  const existing = globalThis[GLOBAL_KEY];
  if (existing && existing.version === HUD_VERSION) {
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
      contain: layout style;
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
      transition: opacity 0.16s ease;
      --accent: #7c3aed;
      --accent-alt: #0074e8;
      --glow-color: rgba(124, 58, 237, 0.72);
    }
    .root[data-mode="hidden"] {
      opacity: 0;
      visibility: hidden;
    }
    .root[data-mode="paused"] {
      --accent: #f59e0b;
      --glow-color: rgba(245, 158, 11, 0.78);
    }
    .frame {
      position: fixed;
      inset: 0;
      pointer-events: none;
      box-sizing: border-box;
      border: 3px solid var(--accent);
      filter: drop-shadow(0 0 2px var(--glow-color)) drop-shadow(0 0 10px rgba(0, 116, 232, 0.35));
      transition: border-color 0.2s ease;
    }
    .root[data-mode="paused"] .frame {
      filter: drop-shadow(0 0 2px var(--glow-color)) drop-shadow(0 0 10px rgba(245, 158, 11, 0.38));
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
      padding: 6px 12px;
      border-radius: 9999px;
      background: rgba(11, 11, 12, 0.92);
      color: #f8fafc;
      font-size: 12.5px;
      line-height: 18px;
      font-weight: 500;
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45), 0 0 10px rgba(124, 58, 237, 0.28);
      user-select: none;
      max-width: calc(100vw - 32px);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #34d399;
      box-shadow: 0 0 6px rgba(52, 211, 153, 0.85);
      animation: ubb-pulse 1.5s ease-in-out infinite;
    }
    .root[data-mode="paused"] .dot {
      background: #fbbf24;
      box-shadow: 0 0 6px rgba(251, 191, 36, 0.85);
      animation: none;
    }
    @keyframes ubb-pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.55; transform: scale(0.85); }
    }
    .label {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 340px;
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
      background: rgba(255, 255, 255, 0.12);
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
    .cursor {
      position: fixed;
      top: 0;
      left: 0;
      pointer-events: none;
      opacity: 0;
      transition: translate 24ms linear, opacity 0.14s ease;
      will-change: translate;
    }
    .cursor[data-shown="true"] {
      opacity: 1;
    }
    .cursor[data-snap="true"] {
      transition: opacity 0.14s ease;
    }
    .cursor-arrow {
      transform-origin: 0 0;
      transition: scale 0.12s cubic-bezier(0.33, 1, 0.68, 1);
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45));
    }
    .cursor[data-pressed="true"] .cursor-arrow {
      scale: 0.78;
    }
    .cursor-arrow path {
      fill: var(--accent-alt);
      stroke: #ffffff;
      stroke-width: 1.6px;
      stroke-linejoin: round;
    }
  `;

  let currentState = { mode: "working", text: "🤖 AI 操作中…", reason: "" };
  let disposed = false;
  let pressTimer = null;
  let idleTimer = null;
  let docElObserved = null;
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

  const cursorEl = document.createElement("div");
  cursorEl.className = "cursor";
  cursorEl.dataset.shown = "false";
  cursorEl.dataset.placed = "false";
  cursorEl.dataset.pressed = "false";
  cursorEl.dataset.snap = "true";

  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("class", "cursor-arrow");
  svg.setAttribute("width", "22");
  svg.setAttribute("height", "22");
  svg.setAttribute("viewBox", "0 0 24 24");
  const path = document.createElementNS(svgNs, "path");
  path.setAttribute("d", "M4 3 L19 11 L12 13 L9 20 Z");
  svg.appendChild(path);
  cursorEl.appendChild(svg);

  root.append(frame, pill, cursorEl);
  shadow.append(styleEl, root);

  function emitSignal(type) {
    try {
      if (typeof globalThis.__ubbHudSignal === "function") {
        globalThis.__ubbHudSignal(JSON.stringify({ type }));
      }
    } catch (_) {}
  }

  function render() {
    const mode = currentState.mode || "working";
    root.dataset.mode = mode;

    if (mode === "hidden") {
      host.style.display = "none";
      cursorEl.dataset.shown = "false";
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
      cursorEl.dataset.shown = "false";
    } else {
      label.textContent = currentState.text || "🤖 AI 操作中…";
      reasonEl.style.display = "none";
      btn.textContent = "接管控制 (Esc)";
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

  function syncDocElObserver(elObserver) {
    const el = document.documentElement;
    if (el && el !== docElObserved) {
      docElObserved = el;
      elObserver.observe(el, { childList: true });
    }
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

  // Shallow MutationObservers ONLY (never observe deep subtrees)
  const docObserver = new MutationObserver(() => {
    if (disposed) return;
    syncDocElObserver(elObserver);
    if (!host.isConnected || (document.fullscreenElement && host.parentNode !== document.fullscreenElement)) {
      mount();
    }
  });
  const elObserver = new MutationObserver(() => {
    if (disposed) return;
    if (!host.isConnected || (document.fullscreenElement && host.parentNode !== document.fullscreenElement)) {
      mount();
    }
  });
  docObserver.observe(document, { childList: true });
  syncDocElObserver(elObserver);
  cleanups.push(() => {
    docObserver.disconnect();
    elObserver.disconnect();
  });

  function pointer(x, y, kind = "move") {
    if (disposed || currentState.mode !== "working") return false;
    const nx = Math.round(Number(x) || 0);
    const ny = Math.round(Number(y) || 0);
    const firstPlace = cursorEl.dataset.placed !== "true";
    cursorEl.dataset.snap = firstPlace ? "true" : "false";
    cursorEl.style.translate = `${nx}px ${ny}px`;
    cursorEl.dataset.placed = "true";
    cursorEl.dataset.shown = "true";

    if (kind === "down") {
      if (pressTimer) clearTimeout(pressTimer);
      cursorEl.dataset.pressed = "true";
    } else if (kind === "up") {
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        pressTimer = null;
        cursorEl.dataset.pressed = "false";
      }, 150);
    }

    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      cursorEl.dataset.shown = "false";
    }, 1800);
    return true;
  }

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
    if (pressTimer) clearTimeout(pressTimer);
    if (idleTimer) clearTimeout(idleTimer);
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
    version: HUD_VERSION,
    setState,
    pointer,
    remount: mount,
    dispose
  };
  globalThis[GLOBAL_KEY] = api;
  mount();
})();
