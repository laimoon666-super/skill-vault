import base64
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

try:
    from . import ax_tree
except ImportError:
    import ax_tree

BASE_URL = "http://127.0.0.1:18998"
SERVER_SCRIPT = os.path.join(os.path.dirname(__file__), "server.py")
TOKEN_FILE = os.path.join(os.path.expanduser("~"), ".browser-delegation", "bridge.token")

SPECIAL_KEYS = {
    "Enter": {"key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": "\r"},
    "Tab": {"key": "Tab", "code": "Tab", "windowsVirtualKeyCode": 9},
    "Escape": {"key": "Escape", "code": "Escape", "windowsVirtualKeyCode": 27},
    "Backspace": {"key": "Backspace", "code": "Backspace", "windowsVirtualKeyCode": 8},
    "Delete": {"key": "Delete", "code": "Delete", "windowsVirtualKeyCode": 46},
    "ArrowDown": {"key": "ArrowDown", "code": "ArrowDown", "windowsVirtualKeyCode": 40},
    "ArrowUp": {"key": "ArrowUp", "code": "ArrowUp", "windowsVirtualKeyCode": 38},
    "ArrowLeft": {"key": "ArrowLeft", "code": "ArrowLeft", "windowsVirtualKeyCode": 37},
    "ArrowRight": {"key": "ArrowRight", "code": "ArrowRight", "windowsVirtualKeyCode": 39},
    " ": {"key": " ", "code": "Space", "windowsVirtualKeyCode": 32, "text": " "},
    "Space": {"key": " ", "code": "Space", "windowsVirtualKeyCode": 32, "text": " "},
}

DETACH_CODES = frozenset({"canceled_by_user", "dragged_out", "stopped_by_user", "tab_closed", "detached"})


class BrowserDelegationError(RuntimeError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


class DebuggerDetachedByUser(BrowserDelegationError):
    pass


class HumanTakeoverError(BrowserDelegationError):
    pass


class PopupWaiter:
    def __init__(self, tab, timeout=15):
        self.tab = tab
        self.timeout = timeout
        self.since_seq = 0

    def __enter__(self):
        self.since_seq = self.tab.get_last_seq()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        return False

    def wait(self, timeout=None):
        return self.tab.wait_for_popup(
            timeout=self.timeout if timeout is None else timeout,
            since_seq=self.since_seq,
        )


class DownloadWaiter:
    def __init__(self, tab, timeout=60):
        self.tab = tab
        self.timeout = timeout
        self.since_seq = 0

    def __enter__(self):
        self.since_seq = self.tab.get_last_seq()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        return False

    def wait(self, timeout=None):
        wait_timeout = self.timeout if timeout is None else timeout
        deadline = time.monotonic() + wait_timeout
        cursor = self.since_seq
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise BrowserDelegationError("等待文件下载完成超时", code="download_timeout")
            res = self.tab.wait_event(
                types=["download_event"],
                tab_id=None,
                since_seq=cursor,
                timeout=remaining,
            )
            if not res.get("matched"):
                raise BrowserDelegationError("等待文件下载完成超时", code="download_timeout")
            ev = res["event"]
            cursor = ev["seq"]
            dl = ev.get("download") or {}
            state = dl.get("state")
            if state == "complete" and dl.get("filename"):
                return dl["filename"]
            if state == "interrupted":
                err = dl.get("error") or "下载被中断"
                raise BrowserDelegationError(f"文件下载失败: {err}", code="download_interrupted")


class BrowserTab:
    def __init__(self, browser, tab_id):
        self.browser = browser
        self.tab_id = tab_id
        self._closed = False
        self._ref_map = {}

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.close()

    def _raise_for_failure(self, res, op_name):
        code = res.get("code")
        err = res.get("error") or f"{op_name} failed"
        if code in DETACH_CODES:
            raise DebuggerDetachedByUser(err, code=code)
        raise BrowserDelegationError(err, code=code)

    def evaluate(self, script, timeout=30):
        res = self.browser.post("evaluate", {"tabId": self.tab_id, "script": script}, timeout=timeout)
        if not res.get("success", False):
            self._raise_for_failure(res, "Evaluate")
        return res.get("value")

    def cdp(self, method, params=None, timeout=30):
        if params is None:
            params = {}
        res = self.browser.post("cdp", {"tabId": self.tab_id, "method": method, "params": params}, timeout=timeout)
        if not res.get("success", False):
            self._raise_for_failure(res, f"CDP {method}")
        return res.get("result")

    def activate(self, focus_window=True):
        res = self.browser.post("activate_tab", {"tabId": self.tab_id, "focus_window": focus_window})
        if not res.get("success", False):
            self._raise_for_failure(res, "activate_tab")
        return True

    def get_last_seq(self):
        return int(self.browser.status().get("last_seq", 0))

    def wait_event(self, types=None, cdp_methods=None, since_seq=None, timeout=20, tab_id="__self__", filt=None):
        payload = {
            "tabId": self.tab_id if tab_id == "__self__" else tab_id,
            "types": types,
            "cdp_methods": cdp_methods,
            "since_seq": 0 if since_seq is None else since_seq,
            "timeout": timeout,
            "filter": filt,
        }
        return self.browser.post("wait_event", payload, timeout=max(30, float(timeout) + 5))

    def wait_for_load(self, timeout=20, since_seq=None):
        res = self.wait_event(
            cdp_methods=["Page.loadEventFired", "Page.frameStoppedLoading"],
            since_seq=since_seq,
            timeout=timeout,
        )
        if res.get("matched"):
            return True
        try:
            state = self.evaluate("document.readyState")
            return state == "complete"
        except Exception:
            return False

    def goto(self, url, wait_load=True, timeout=20):
        since_seq = self.get_last_seq()
        res = self.cdp("Page.navigate", {"url": url})
        if wait_load:
            self.wait_for_load(timeout=timeout, since_seq=since_seq)
        return res

    def wait_for_selector(self, selector, visible=True, timeout=15, poll_interval=0.25):
        deadline = time.monotonic() + timeout
        sel_json = json.dumps(selector)
        vis_json = json.dumps(bool(visible))
        script = f"""
        (() => {{
            const el = document.querySelector({sel_json});
            if (!el) return false;
            if (!{vis_json}) return true;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        }})()
        """
        while True:
            if self.evaluate(script):
                return True
            if time.monotonic() >= deadline:
                raise BrowserDelegationError(f"等待元素超时: {selector}", code="selector_timeout")
            time.sleep(poll_interval)

    def get_title(self):
        return self.evaluate("document.title")

    def get_url(self):
        return self.evaluate("window.location.href")

    def _resolve_selector_backend_id(self, selector):
        res = self.cdp(
            "Runtime.evaluate",
            {
                "expression": f"document.querySelector({json.dumps(selector)})",
                "returnByValue": False,
            },
        )
        obj = (res or {}).get("result") or {}
        object_id = obj.get("objectId")
        if not object_id:
            return None
        try:
            desc = self.cdp("DOM.describeNode", {"objectId": object_id})
            node = (desc or {}).get("node") or {}
            return node.get("backendNodeId")
        finally:
            try:
                self.cdp("Runtime.releaseObject", {"objectId": object_id})
            except Exception:
                pass

    def _get_clickable_point(self, backend_node_id):
        try:
            self.cdp("DOM.scrollIntoViewIfNeeded", {"backendNodeId": backend_node_id})
        except Exception:
            pass

        quads = []
        try:
            res = self.cdp("DOM.getContentQuads", {"backendNodeId": backend_node_id})
            quads = (res or {}).get("quads") or []
        except Exception:
            quads = []

        if not quads:
            try:
                box = self.cdp("DOM.getBoxModel", {"backendNodeId": backend_node_id})
                content = ((box or {}).get("model") or {}).get("content")
                if content and len(content) >= 8:
                    quads = [content]
            except Exception:
                quads = []

        for quad in quads:
            if len(quad) >= 8:
                xs = [quad[0], quad[2], quad[4], quad[6]]
                ys = [quad[1], quad[3], quad[5], quad[7]]
                width = max(xs) - min(xs)
                height = max(ys) - min(ys)
                if width > 0 and height > 0:
                    return sum(xs) / 4.0, sum(ys) / 4.0
        return None

    def click_backend_node(self, backend_node_id):
        point = self._get_clickable_point(backend_node_id)
        if point is None:
            return False
        x, y = point
        self.cdp("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
        self.cdp(
            "Input.dispatchMouseEvent",
            {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1},
        )
        self.cdp(
            "Input.dispatchMouseEvent",
            {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1},
        )
        return True

    def click(self, selector, timeout=10, use_cdp=True):
        if timeout > 0:
            try:
                self.wait_for_selector(selector, visible=False, timeout=timeout)
            except DebuggerDetachedByUser:
                raise
            except BrowserDelegationError:
                return False

        if use_cdp:
            backend_id = self._resolve_selector_backend_id(selector)
            if backend_id is None:
                return False
            if self.click_backend_node(backend_id):
                return True

        script = f"""
        (() => {{
            const el = document.querySelector({json.dumps(selector)});
            if (el) {{
                el.scrollIntoView({{ behavior: 'instant', block: 'center' }});
                el.dispatchEvent(new MouseEvent('mousedown', {{ bubbles: true }}));
                el.dispatchEvent(new MouseEvent('mouseup', {{ bubbles: true }}));
                el.click();
                return true;
            }}
            return false;
        }})()
        """
        return bool(self.evaluate(script))

    def press_key(self, key):
        spec = SPECIAL_KEYS.get(key)
        if spec:
            base = {k: v for k, v in spec.items() if k != "text"}
            down_params = {"type": "rawKeyDown", **base}
            if "text" in spec:
                down_params["text"] = spec["text"]
            up_params = {"type": "keyUp", **base}
        else:
            down_params = {"type": "keyDown", "key": key, "text": key}
            up_params = {"type": "keyUp", "key": key}
        self.cdp("Input.dispatchKeyEvent", down_params)
        self.cdp("Input.dispatchKeyEvent", up_params)

    def fill_backend_node(self, backend_node_id, value, clear=True):
        val_str = str(value)
        resolved = self.cdp("DOM.resolveNode", {"backendNodeId": backend_node_id})
        object_id = ((resolved or {}).get("object") or {}).get("objectId")
        if not object_id:
            return False

        try:
            inspect_res = self.cdp(
                "Runtime.callFunctionOn",
                {
                    "objectId": object_id,
                    "functionDeclaration": """
                    function(val, shouldClear) {
                        const tag = (this.tagName || '').toUpperCase();
                        if (tag === 'SELECT') {
                            let matched = false;
                            for (const opt of this.options) {
                                if (opt.value === val || opt.text === val) {
                                    this.value = opt.value;
                                    matched = true;
                                    break;
                                }
                            }
                            if (!matched) this.value = val;
                            this.dispatchEvent(new Event('input', { bubbles: true }));
                            this.dispatchEvent(new Event('change', { bubbles: true }));
                            return { kind: 'select', hasText: false };
                        }
                        this.scrollIntoView?.({ behavior: 'instant', block: 'center' });
                        this.focus?.();
                        if (shouldClear) {
                            if (tag === 'INPUT' || tag === 'TEXTAREA') {
                                this.select?.();
                                return { kind: 'input', hasText: Boolean(this.value) };
                            }
                            if (this.isContentEditable) {
                                const sel = window.getSelection();
                                const range = document.createRange();
                                range.selectNodeContents(this);
                                sel.removeAllRanges();
                                sel.addRange(range);
                                return { kind: 'editable', hasText: Boolean(this.textContent) };
                            }
                        }
                        return { kind: 'input', hasText: false };
                    }
                    """,
                    "arguments": [{"value": val_str}, {"value": bool(clear)}],
                    "returnByValue": True,
                },
            )
            info = ((inspect_res or {}).get("result") or {}).get("value") or {}
            if info.get("kind") == "select":
                return True

            try:
                self.cdp("DOM.focus", {"backendNodeId": backend_node_id})
            except Exception:
                pass

            if clear and info.get("hasText"):
                self.press_key("Backspace")
            self.cdp("Input.insertText", {"text": val_str})
            return True
        finally:
            try:
                self.cdp("Runtime.releaseObject", {"objectId": object_id})
            except Exception:
                pass

    def fill(self, selector, value, clear=True, timeout=10):
        if timeout > 0:
            try:
                self.wait_for_selector(selector, visible=False, timeout=timeout)
            except DebuggerDetachedByUser:
                raise
            except BrowserDelegationError:
                return False

        backend_id = self._resolve_selector_backend_id(selector)
        if backend_id is None:
            return False
        return self.fill_backend_node(backend_id, value, clear=clear)

    def upload_file(self, selector, file_paths, timeout=10):
        if isinstance(file_paths, str):
            paths = [file_paths]
        else:
            paths = list(file_paths)
        abs_paths = [os.path.abspath(p) for p in paths]

        if timeout > 0:
            self.wait_for_selector(selector, visible=False, timeout=timeout)
        backend_id = self._resolve_selector_backend_id(selector)
        if backend_id is None:
            raise BrowserDelegationError(f"未找到文件上传控件: {selector}", code="element_not_found")
        self.cdp("DOM.setFileInputFiles", {"backendNodeId": backend_id, "files": abs_paths})
        return True

    def _collect_password_backend_ids(self):
        pwd_ids = set()
        try:
            res = self.cdp(
                "Runtime.evaluate",
                {
                    "expression": "Array.from(document.querySelectorAll('input[type=\"password\"]'))",
                    "returnByValue": False,
                },
            )
            arr_id = ((res or {}).get("result") or {}).get("objectId")
            if not arr_id:
                return pwd_ids
            try:
                props = self.cdp("Runtime.getProperties", {"objectId": arr_id, "ownProperties": True})
                for item in (props or {}).get("result") or []:
                    if not item.get("name", "").isdigit():
                        continue
                    el_id = (item.get("value") or {}).get("objectId")
                    if not el_id:
                        continue
                    try:
                        desc = self.cdp("DOM.describeNode", {"objectId": el_id})
                        bid = ((desc or {}).get("node") or {}).get("backendNodeId")
                        if bid is not None:
                            pwd_ids.add(bid)
                    except Exception:
                        pass
            finally:
                try:
                    self.cdp("Runtime.releaseObject", {"objectId": arr_id})
                except Exception:
                    pass
        except Exception:
            pass
        return pwd_ids

    def snapshot(self, interactive_only=False, include_frames=False, max_nodes=400):
        pwd_ids = self._collect_password_backend_ids()
        frame_ids = [None]
        if include_frames:
            try:
                tree = self.cdp("Page.getFrameTree")
                collected = []

                def _walk_frames(node):
                    frame = (node or {}).get("frame") or {}
                    if frame.get("id"):
                        collected.append(frame["id"])
                    for child in (node or {}).get("childFrames") or []:
                        _walk_frames(child)

                _walk_frames((tree or {}).get("frameTree"))
                if collected:
                    frame_ids = collected
            except Exception:
                frame_ids = [None]

        chunks = []
        merged_refs = {}
        next_ref = 1
        remaining = max_nodes

        for fid in frame_ids:
            if remaining <= 0:
                break
            params = {"frameId": fid} if fid and len(frame_ids) > 1 else {}
            res = self.cdp("Accessibility.getFullAXTree", params)
            nodes = (res or {}).get("nodes") or []
            text, refs = ax_tree.build_snapshot(
                nodes,
                password_backend_ids=pwd_ids,
                interactive_only=interactive_only,
                max_nodes=remaining,
                start_ref=next_ref,
                frame_id=fid,
            )
            if text:
                if fid and len(frame_ids) > 1 and fid != frame_ids[0]:
                    chunks.append(f"--- iframe ({fid}) ---\n{text}")
                else:
                    chunks.append(text)
                remaining -= len(text.splitlines())
            merged_refs.update(refs)
            next_ref += len(refs)

        self._ref_map = merged_refs
        return "\n".join(chunks)

    def _get_ref_target(self, ref):
        target = self._ref_map.get(ref)
        if not target:
            raise BrowserDelegationError(f"未知或过期的元素引用: {ref}，请先调用 snapshot()", code="unknown_ref")
        return target

    def click_ref(self, ref):
        target = self._get_ref_target(ref)
        return self.click_backend_node(target["backendNodeId"])

    def fill_ref(self, ref, value, clear=True):
        target = self._get_ref_target(ref)
        return self.fill_backend_node(target["backendNodeId"], value, clear=clear)

    def expect_popup(self, timeout=15):
        return PopupWaiter(self, timeout=timeout)

    def wait_for_popup(self, timeout=15, since_seq=None):
        res = self.wait_event(
            types=["tab_opened"],
            tab_id=None,
            since_seq=since_seq,
            timeout=timeout,
            filt={"openerTabId": self.tab_id},
        )
        if not res.get("matched"):
            raise BrowserDelegationError("等待新弹窗标签页超时", code="popup_timeout")
        new_tab_id = res["event"].get("tabId")
        return BrowserTab(self.browser, new_tab_id)

    def expect_download(self, timeout=60):
        return DownloadWaiter(self, timeout=timeout)

    def set_hud(self, mode, text=None, reason="", ignore_input=None):
        res = self.browser.post(
            "set_hud",
            {
                "tabId": self.tab_id,
                "mode": mode,
                "text": text,
                "reason": reason,
                "ignore_input": ignore_input,
            },
        )
        if not res.get("success", False):
            self._raise_for_failure(res, "set_hud")
        return True

    def wait_for_human(self, reason="请完成人工操作后点击「交还 AI」", timeout=300, activate=True):
        if activate:
            self.activate(focus_window=True)
        since_seq = self.get_last_seq()
        self.set_hud("paused", text="等待人工操作", reason=reason, ignore_input=False)
        res = self.wait_event(
            types=["human_resumed", "debugger_detached", "tab_dragged_out", "stopped_by_user", "tab_closed"],
            tab_id=self.tab_id,
            since_seq=since_seq,
            timeout=timeout,
        )
        if not res.get("matched"):
            raise HumanTakeoverError("等待人工接管超时", code="human_timeout")
        ev = res["event"]
        if ev.get("type") == "human_resumed":
            return True
        code = ev.get("reason") or ev.get("type")
        raise DebuggerDetachedByUser(f"人工接管期间标签页已断开 ({code})", code=code)

    def get_cookies(self, urls=None):
        params = {"urls": list(urls)} if urls else {}
        res = self.cdp("Network.getCookies", params)
        return (res or {}).get("cookies", [])

    def screenshot(self, output_path="screenshot.png", full_page=False):
        params = {"format": "png"}
        if full_page:
            params["captureBeyondViewport"] = True
        res = self.cdp("Page.captureScreenshot", params)
        b64 = (res or {}).get("data")
        if b64:
            with open(output_path, "wb") as f:
                f.write(base64.b64decode(b64))
            return os.path.abspath(output_path)
        return None

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            self.browser.post("detach_tab", {"tabId": self.tab_id}, timeout=5)
        except Exception:
            pass
        try:
            self.browser.post("close_tab", {"tabId": self.tab_id}, timeout=5)
        except Exception:
            pass


class BrowserDelegation:
    def __init__(self, base_url=BASE_URL, token=None, token_file=TOKEN_FILE):
        self.base_url = base_url.rstrip("/")
        self.token_file = token_file
        self._explicit_token = token
        self._token = token

    def _get_token(self, refresh=False):
        if self._explicit_token is not None:
            return self._explicit_token
        if refresh or self._token is None:
            if self.token_file and os.path.exists(self.token_file):
                try:
                    with open(self.token_file, "r", encoding="utf-8") as f:
                        self._token = f.read().strip()
                except OSError:
                    self._token = ""
            else:
                self._token = ""
        return self._token or ""

    def _http_call(self, method, endpoint, data=None, timeout=30, refresh_on_401=True):
        body = None
        headers = {"X-Bridge-Token": self._get_token()}
        if data is not None:
            body = json.dumps(data).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(
            f"{self.base_url}/{endpoint.lstrip('/')}",
            data=body,
            headers=headers,
            method=method,
        )
        try:
            res = urllib.request.urlopen(req, timeout=timeout)
            return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 401 and refresh_on_401 and self._explicit_token is None:
                self._get_token(refresh=True)
                return self._http_call(method, endpoint, data=data, timeout=timeout, refresh_on_401=False)
            err_body = e.read().decode("utf-8", errors="replace")
            try:
                err_json = json.loads(err_body)
                code = err_json.get("code")
                msg = err_json.get("error", err_body)
                if code in DETACH_CODES:
                    raise DebuggerDetachedByUser(msg, code=code)
                raise BrowserDelegationError(msg, code=code)
            except json.JSONDecodeError:
                raise BrowserDelegationError(f"HTTP {e.code}: {err_body}")

    def get(self, endpoint, timeout=30):
        self.ensure_server_running()
        return self._http_call("GET", endpoint, timeout=timeout)

    def post(self, endpoint, data=None, timeout=30):
        if data is None:
            data = {}
        self.ensure_server_running()
        return self._http_call("POST", endpoint, data=data, timeout=timeout)

    def ensure_server_running(self):
        try:
            res = self._http_call("GET", "status", timeout=2)
            if res.get("version") != "2.0.0":
                raise BrowserDelegationError(
                    "检测到旧版桥接服务正在运行，请先结束旧版 server.py 进程以启用 v2.0.0",
                    code="stale_server_version",
                )
            return res
        except BrowserDelegationError:
            raise
        except Exception:
            pass

        if self.base_url != BASE_URL.rstrip("/"):
            raise BrowserDelegationError(f"无法连接到指定的桥接服务: {self.base_url}", code="server_unreachable")

        print("[BrowserDelegation] 检测到本地桥接服务未启动，正在自动唤起后台守护进程...")
        creationflags = (
            (subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP)
            if os.name == "nt"
            else 0
        )
        subprocess.Popen(
            [sys.executable, SERVER_SCRIPT],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=creationflags,
        )
        for _ in range(15):
            time.sleep(0.5)
            try:
                self._get_token(refresh=True)
                return self._http_call("GET", "status", timeout=2)
            except Exception:
                pass
        raise BrowserDelegationError("启动本地服务失败，请检查端口 18998/18999 是否被占用！", code="server_start_failed")

    def status(self):
        return self.ensure_server_running()

    def list_tabs(self):
        res = self.get("tabs")
        return res.get("tabs", [])

    def stop_all(self):
        return self.post("stop_all", {})

    def set_blocked_domains(self, domains):
        return self.post("set_blocked_domains", {"domains": list(domains)})

    def open_tab(
        self,
        url="about:blank",
        active=False,
        group_name="🤖 AI 代操作进行中...",
        wait_load=True,
        wait_timeout=20,
        auto_dialog="dismiss",
        hud=True,
        hud_text="🤖 AI 操作中…",
        connect_timeout=6.0,
    ):
        st = self.status()
        if not st.get("connected") and connect_timeout > 0:
            deadline = time.monotonic() + connect_timeout
            while not st.get("connected") and time.monotonic() < deadline:
                time.sleep(0.3)
                st = self.status()
        if not st.get("connected"):
            raise BrowserDelegationError(
                "Chrome 插件未连接！请确保 Chrome 正在运行且已安装并开启「AI Agent 浏览器自动化桥接」扩展。",
                code="extension_disconnected",
            )

        since_seq = int(st.get("last_seq", 0))
        res = self.post(
            "open_tab",
            {
                "url": url,
                "active": active,
                "group_name": group_name,
                "auto_dialog": auto_dialog,
                "hud": hud,
                "hud_text": hud_text,
            },
        )
        if not res.get("success", False):
            raise BrowserDelegationError(res.get("error") or f"打开标签页失败: {res}", code=res.get("code"))
        tab_id = res.get("tabId")
        if not tab_id:
            raise BrowserDelegationError(f"打开标签页失败: {res}")

        tab = BrowserTab(self, tab_id)
        if wait_load and url and url != "about:blank":
            tab.wait_for_load(timeout=wait_timeout, since_seq=since_seq)
        return tab

    def get_cookies(self, url):
        res = self.post("get_cookies", {"url": url})
        if res.get("success", False):
            return res.get("cookies", [])
        if res.get("code") == "no_attached_tab" and url:
            with self.open_tab(url, active=False, hud=False, wait_load=True) as tab:
                return tab.get_cookies([url])
        raise BrowserDelegationError(res.get("error") or "读取 Cookie 失败", code=res.get("code"))
