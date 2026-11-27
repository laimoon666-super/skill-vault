import asyncio
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

import websockets

sys.path.insert(0, os.path.dirname(__file__))

import ax_tree
from client import BrowserDelegation, BrowserDelegationError, DebuggerDetachedByUser
from server import BridgeServer


class FakeExtensionClient:
    """Simulates the MV3 Chrome extension over WebSocket for deterministic E2E tests."""

    def __init__(self, ws_url, origin="chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"):
        self.ws_url = ws_url
        self.origin = origin
        self.ws = None
        self.received_actions = []
        self.cdp_calls = []
        self.open_tabs = {}
        self._next_tab_id = 100
        self._stop = False
        self._task = None

    async def start(self):
        self.ws = await websockets.connect(self.ws_url, origin=self.origin)
        await self.ws.send(
            json.dumps(
                {
                    "type": "hello",
                    "data": {"version": "2.0.0", "agent": "MockChromeBridge", "extensionId": "a" * 32},
                }
            )
        )
        self._task = asyncio.create_task(self._loop())

    async def stop(self):
        self._stop = True
        if self.ws is not None:
            await self.ws.close()
        if self._task is not None:
            try:
                await self._task
            except Exception:
                pass

    async def push(self, payload):
        await self.ws.send(json.dumps(payload))

    async def _loop(self):
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                req_id = msg.get("id")
                action = msg.get("action")
                self.received_actions.append(msg)

                if action == "ping":
                    await self.push({"id": req_id, "success": True, "pong": True})
                elif action == "open_tab":
                    tid = self._next_tab_id
                    self._next_tab_id += 1
                    url = msg.get("url", "about:blank")
                    self.open_tabs[tid] = {
                        "tabId": tid,
                        "url": url,
                        "title": "Mock Page",
                        "active": bool(msg.get("active", False)),
                        "groupId": 1,
                        "paused": False,
                    }
                    await self.push({"id": req_id, "success": True, "tabId": tid, "groupId": 1})
                    if url and url != "about:blank":
                        await asyncio.sleep(0.02)
                        await self.push(
                            {"type": "cdp_event", "tabId": tid, "method": "Page.loadEventFired", "params": {"timestamp": 1.0}}
                        )
                elif action == "list_tabs":
                    await self.push({"id": req_id, "success": True, "tabs": list(self.open_tabs.values())})
                elif action == "activate_tab":
                    tid = msg.get("tabId")
                    if tid in self.open_tabs:
                        self.open_tabs[tid]["active"] = True
                    await self.push({"id": req_id, "success": True})
                elif action == "detach_tab":
                    await self.push({"id": req_id, "success": True})
                elif action == "close_tab":
                    self.open_tabs.pop(msg.get("tabId"), None)
                    await self.push({"id": req_id, "success": True})
                elif action == "stop_all":
                    for tid in list(self.open_tabs):
                        await self.push({"type": "stopped_by_user", "tabId": tid, "reason": "stopped_by_user"})
                    self.open_tabs.clear()
                    await self.push({"id": req_id, "success": True})
                elif action == "set_hud":
                    tid = msg.get("tabId")
                    if tid in self.open_tabs:
                        self.open_tabs[tid]["paused"] = msg.get("mode") == "paused"
                    await self.push({"id": req_id, "success": True})
                elif action == "set_blocked_domains":
                    await self.push({"id": req_id, "success": True, "blockedDomains": msg.get("domains", [])})
                elif action == "get_cookies":
                    if not self.open_tabs:
                        await self.push(
                            {
                                "id": req_id,
                                "success": False,
                                "code": "no_attached_tab",
                                "error": "需要至少一个已附加标签页",
                            }
                        )
                    else:
                        await self.push(
                            {
                                "id": req_id,
                                "success": True,
                                "cookies": [{"name": "sid", "value": "mock-cookie", "domain": "example.com"}],
                            }
                        )
                elif action == "evaluate":
                    script = msg.get("script", "")
                    if "document.querySelector(" in script:
                        await self.push({"id": req_id, "success": True, "value": True})
                    elif "document.title" in script:
                        await self.push({"id": req_id, "success": True, "value": "Mock Title"})
                    elif "window.location.href" in script:
                        tid = msg.get("tabId")
                        await self.push({"id": req_id, "success": True, "value": self.open_tabs.get(tid, {}).get("url", "")})
                    elif "document.readyState" in script:
                        await self.push({"id": req_id, "success": True, "value": "complete"})
                    else:
                        await self.push({"id": req_id, "success": True, "value": None})
                elif action == "cdp":
                    await self._handle_cdp(req_id, msg)
                else:
                    await self.push({"id": req_id, "success": False, "error": f"unknown: {action}"})
        except websockets.exceptions.ConnectionClosed:
            pass

    async def _handle_cdp(self, req_id, msg):
        tid = msg.get("tabId")
        method = msg.get("method")
        params = msg.get("params", {})
        self.cdp_calls.append((tid, method, params))

        if method == "Page.navigate":
            url = params.get("url", "")
            if tid in self.open_tabs:
                self.open_tabs[tid]["url"] = url
            await self.push({"id": req_id, "success": True, "result": {"frameId": "F1"}})
            await asyncio.sleep(0.02)
            await self.push(
                {"type": "cdp_event", "tabId": tid, "method": "Page.loadEventFired", "params": {"timestamp": 2.0}}
            )
            return

        if method == "Runtime.evaluate":
            expr = params.get("expression", "")
            if "querySelectorAll" in expr:
                await self.push({"id": req_id, "success": True, "result": {"result": {"objectId": "arr-1"}}})
            elif "#select" in expr:
                await self.push({"id": req_id, "success": True, "result": {"result": {"objectId": "obj-select"}}})
            elif "#file" in expr:
                await self.push({"id": req_id, "success": True, "result": {"result": {"objectId": "obj-file"}}})
            elif "#editable" in expr:
                await self.push({"id": req_id, "success": True, "result": {"result": {"objectId": "obj-edit"}}})
            else:
                await self.push({"id": req_id, "success": True, "result": {"result": {"objectId": "obj-btn"}}})
            return

        if method == "Runtime.getProperties":
            await self.push(
                {
                    "id": req_id,
                    "success": True,
                    "result": {"result": [{"name": "0", "value": {"objectId": "pwd-el-1"}}]},
                }
            )
            return

        if method == "DOM.describeNode":
            oid = params.get("objectId")
            mapping = {
                "obj-btn": 101,
                "obj-select": 102,
                "obj-file": 103,
                "obj-edit": 104,
                "pwd-el-1": 202,
            }
            await self.push(
                {"id": req_id, "success": True, "result": {"node": {"backendNodeId": mapping.get(oid, 101)}}}
            )
            return

        if method == "DOM.resolveNode":
            bid = params.get("backendNodeId")
            await self.push({"id": req_id, "success": True, "result": {"object": {"objectId": f"resolved-{bid}"}}})
            return

        if method == "Runtime.callFunctionOn":
            oid = params.get("objectId", "")
            if oid == "resolved-102":
                await self.push(
                    {"id": req_id, "success": True, "result": {"result": {"value": {"kind": "select", "hasText": False}}}}
                )
            else:
                await self.push(
                    {"id": req_id, "success": True, "result": {"result": {"value": {"kind": "input", "hasText": True}}}}
                )
            return

        if method == "DOM.getContentQuads":
            await self.push(
                {
                    "id": req_id,
                    "success": True,
                    "result": {"quads": [[10, 10, 110, 10, 110, 50, 10, 50]]},
                }
            )
            return

        if method == "Accessibility.getFullAXTree":
            nodes = [
                {"nodeId": "1", "ignored": False, "role": {"value": "RootWebArea"}, "name": {"value": "控制台"}, "childIds": ["2", "3", "4", "5", "6"]},
                {"nodeId": "2", "ignored": True, "role": {"value": "generic"}, "childIds": ["2a"]},
                {"nodeId": "2a", "ignored": False, "role": {"value": "heading"}, "name": {"value": "广告数据总览"}, "properties": [{"name": "level", "value": {"value": 1}}], "childIds": []},
                {"nodeId": "3", "ignored": False, "role": {"value": "textbox"}, "name": {"value": "搜索应用"}, "value": {"value": ""}, "backendDOMNodeId": 301, "childIds": []},
                {"nodeId": "4", "ignored": False, "role": {"value": "textbox"}, "name": {"value": "密码"}, "value": {"value": "super-secret"}, "backendDOMNodeId": 202, "childIds": []},
                {"nodeId": "5", "ignored": False, "role": {"value": "button"}, "name": {"value": "导出 CSV"}, "backendDOMNodeId": 302, "childIds": []},
                {"nodeId": "6", "ignored": False, "role": {"value": "InlineTextBox"}, "name": {"value": "noise"}, "childIds": []},
            ]
            await self.push({"id": req_id, "success": True, "result": {"nodes": nodes}})
            return

        if method == "Network.getCookies":
            await self.push(
                {
                    "id": req_id,
                    "success": True,
                    "result": {"cookies": [{"name": "sid", "value": "cdp-cookie", "domain": "example.com"}]},
                }
            )
            return

        await self.push({"id": req_id, "success": True, "result": {}})


class TestAXTree(unittest.TestCase):
    def test_snapshot_filters_noise_and_redacts_passwords(self):
        nodes = [
            {"nodeId": "1", "ignored": False, "role": {"value": "RootWebArea"}, "name": {"value": "Login"}, "childIds": ["2", "3", "4", "5"]},
            {"nodeId": "2", "ignored": True, "role": {"value": "generic"}, "childIds": ["2b"]},
            {"nodeId": "2b", "ignored": False, "role": {"value": "button"}, "name": {"value": "登录"}, "backendDOMNodeId": 11, "childIds": []},
            {"nodeId": "3", "ignored": False, "role": {"value": "textbox"}, "name": {"value": "密码A"}, "value": {"value": "abc123"}, "backendDOMNodeId": 22, "childIds": ["3a"]},
            {"nodeId": "3a", "ignored": False, "role": {"value": "StaticText"}, "name": {"value": "••••••"}, "childIds": []},
            {"nodeId": "4", "ignored": False, "role": {"value": "textbox"}, "name": {"value": "密码B"}, "value": {"value": "xyz999"}, "properties": [{"name": "protected", "value": {"value": True}}], "backendDOMNodeId": 23, "childIds": []},
            {"nodeId": "5", "ignored": False, "role": {"value": "InlineTextBox"}, "name": {"value": "ignore me"}, "childIds": []},
        ]
        text, refs = ax_tree.build_snapshot(nodes, password_backend_ids={22})
        self.assertIn('[e1] button "登录"', text)
        self.assertIn('[e2] textbox "密码A" value="[REDACTED]"', text)
        self.assertIn('[e3] textbox "密码B" value="[REDACTED]"', text)
        self.assertNotIn("abc123", text)
        self.assertNotIn("xyz999", text)
        self.assertNotIn("••••••", text)
        self.assertNotIn("InlineTextBox", text)
        self.assertEqual(refs["e1"]["backendNodeId"], 11)
        self.assertEqual(refs["e2"]["backendNodeId"], 22)
        self.assertEqual(refs["e3"]["backendNodeId"], 23)


class TestBridgeServerAndSDK(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.token = "test-bridge-token-xyz"
        self.token_path = os.path.join(self.tmpdir.name, "bridge.token")
        self.loop = asyncio.new_event_loop()
        self.server = BridgeServer(
            ws_port=0,
            http_port=0,
            token=self.token,
            token_path=self.token_path,
            config_path=os.path.join(self.tmpdir.name, "config.json"),
        )
        started = threading.Event()

        def _run_loop():
            asyncio.set_event_loop(self.loop)
            self.loop.run_until_complete(self.server.start())
            started.set()
            self.loop.run_forever()

        self.thread = threading.Thread(target=_run_loop, daemon=True)
        self.thread.start()
        started.wait(timeout=5)
        self.base_url = f"http://127.0.0.1:{self.server.actual_http_port}"
        self.ws_url = f"ws://127.0.0.1:{self.server.actual_ws_port}"

    def tearDown(self):
        async def _shutdown():
            await self.server.stop()

        if self.loop.is_running():
            fut = asyncio.run_coroutine_threadsafe(_shutdown(), self.loop)
            fut.result(timeout=5)
            self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(timeout=5)
        self.loop.close()
        self.tmpdir.cleanup()

    def _coro(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout=10)

    def _raw_http(self, path, headers=None, method="GET", body=None):
        req = urllib.request.Request(
            f"{self.base_url}/{path}",
            data=body,
            headers=headers or {},
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read().decode("utf-8"))

    def test_http_and_ws_security_guards(self):
        # 1. Missing token -> 401
        code, _ = self._raw_http("status")
        self.assertEqual(code, 401)

        # 2. Wrong token -> 401
        code, _ = self._raw_http("status", headers={"X-Bridge-Token": "wrong"})
        self.assertEqual(code, 401)

        # 3. Valid token + browser Origin -> 403
        code, _ = self._raw_http("status", headers={"X-Bridge-Token": self.token, "Origin": "https://evil.com"})
        self.assertEqual(code, 403)

        # 4. Valid token, no Origin -> 200
        code, body = self._raw_http("status", headers={"X-Bridge-Token": self.token})
        self.assertEqual(code, 200)
        self.assertEqual(body["version"], "2.0.0")

        # 5. WebSocket with https Origin -> rejected
        async def _try_ws(origin):
            kwargs = {"origin": origin} if origin is not None else {}
            try:
                async with websockets.connect(self.ws_url, **kwargs):
                    return True
            except Exception:
                return False

        self.assertFalse(self._coro(_try_ws("https://evil.com")))
        self.assertFalse(self._coro(_try_ws(None)))
        self.assertTrue(self._coro(_try_ws("chrome-extension://" + "a" * 32)))

    def test_e2e_cdp_input_axtree_popup_download_and_human(self):
        ext = FakeExtensionClient(self.ws_url)
        self._coro(ext.start())
        try:
            browser = BrowserDelegation(base_url=self.base_url, token=self.token)
            st = browser.status()
            self.assertTrue(st["connected"])
            self.assertEqual(st["connections"], 1)

            # get_cookies fallback when no tab is attached yet
            cookies = browser.get_cookies("https://example.com")
            self.assertEqual(cookies[0]["value"], "cdp-cookie")

            with browser.open_tab("https://example.com/admin", active=False) as tab:
                self.assertEqual(tab.get_title(), "Mock Title")
                tab.goto("https://example.com/report")

                # Native CDP click (without Input.setIgnoreInputEvents blocking mouse events)
                self.assertTrue(tab.click("#submit-btn"))
                methods = [m for (_tid, m, _p) in ext.cdp_calls]
                self.assertIn("DOM.scrollIntoViewIfNeeded", methods)
                self.assertIn("DOM.getContentQuads", methods)
                self.assertIn("Input.dispatchMouseEvent", methods)
                ignore_true_calls = [
                    p for (_tid, m, p) in ext.cdp_calls
                    if m == "Input.setIgnoreInputEvents" and p.get("ignore") is True
                ]
                self.assertEqual(ignore_true_calls, [])

                # Native CDP fill on input/editable and select
                self.assertTrue(tab.fill("#editable", "你好世界"))
                self.assertTrue(tab.fill("#select", "option-1"))
                self.assertIn("Input.insertText", methods + [m for (_tid, m, _p) in ext.cdp_calls])

                # Upload file
                self.assertTrue(tab.upload_file("#file", ["demo.csv"]))
                upload_calls = [p for (_tid, m, p) in ext.cdp_calls if m == "DOM.setFileInputFiles"]
                self.assertTrue(upload_calls)
                self.assertTrue(upload_calls[-1]["files"][0].endswith("demo.csv"))

                # AXTree snapshot + password redaction + click_ref/fill_ref
                snap = tab.snapshot()
                self.assertIn('[e2] textbox "密码" value="[REDACTED]"', snap)
                self.assertNotIn("super-secret", snap)
                self.assertTrue(tab.fill_ref("e1", "CleanPro"))
                self.assertTrue(tab.click_ref("e3"))

                # Popup adoption
                with tab.expect_popup(timeout=5) as pop:
                    self._coro(ext.push({"type": "tab_opened", "tabId": 999, "openerTabId": tab.tab_id, "url": "https://example.com/pop"}))
                popup_tab = pop.wait()
                self.assertEqual(popup_tab.tab_id, 999)

                # Download completion
                with tab.expect_download(timeout=5) as dl:
                    async def _push_dl():
                        await ext.push({"type": "download_event", "phase": "created", "download": {"id": 7, "state": "in_progress", "filename": ""}})
                        await asyncio.sleep(0.02)
                        await ext.push({"type": "download_event", "phase": "changed", "download": {"id": 7, "state": "complete", "filename": "C:\\Downloads\\report.csv"}})
                    self.loop.call_soon_threadsafe(asyncio.create_task, _push_dl())
                self.assertEqual(dl.wait(), "C:\\Downloads\\report.csv")

                # Human takeover wait & resume
                async def _resume_later():
                    await asyncio.sleep(0.05)
                    await ext.push({"type": "human_resumed", "tabId": tab.tab_id})

                self.loop.call_soon_threadsafe(asyncio.create_task, _resume_later())
                self.assertTrue(tab.wait_for_human(reason="请完成滑块验证", timeout=5))

                # User cancels debugging -> DebuggerDetachedByUser
                self._coro(ext.push({"type": "debugger_detached", "tabId": tab.tab_id, "reason": "canceled_by_user"}))
                time.sleep(0.05)
                with self.assertRaises(DebuggerDetachedByUser) as ctx:
                    tab.evaluate("1 + 1")
                self.assertEqual(ctx.exception.code, "canceled_by_user")

            # Dragged out raises DebuggerDetachedByUser too
            with browser.open_tab("https://example.com/2", active=False) as tab2:
                self._coro(ext.push({"type": "tab_dragged_out", "tabId": tab2.tab_id, "reason": "dragged_out"}))
                time.sleep(0.05)
                with self.assertRaises(DebuggerDetachedByUser) as ctx2:
                    tab2.click("#btn")
                self.assertEqual(ctx2.exception.code, "dragged_out")
        finally:
            self._coro(ext.stop())


if __name__ == "__main__":
    unittest.main()
