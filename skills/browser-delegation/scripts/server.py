import asyncio
import hmac
import json
import os
import re
import secrets
import sys
import time
from collections import defaultdict, deque
from aiohttp import web
import websockets
from websockets.datastructures import Headers
from websockets.http11 import Response

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

VERSION = "2.0.0"
WS_PORT = 18999
HTTP_PORT = 18998
CONFIG_DIR = os.path.join(os.path.expanduser("~"), ".browser-delegation")
TOKEN_FILE = os.path.join(CONFIG_DIR, "bridge.token")
CONFIG_FILE = os.path.join(CONFIG_DIR, "config.json")
EXTENSION_ORIGIN_RE = re.compile(r"^chrome-extension://[a-p]{32}$")


def _write_token_file(token_path, token):
    parent = os.path.dirname(os.path.abspath(token_path))
    os.makedirs(parent, exist_ok=True)
    with open(token_path, "w", encoding="utf-8") as f:
        f.write(token)
    if os.name != "nt":
        try:
            os.chmod(token_path, 0o600)
        except OSError:
            pass


def _load_blocked_domains(config_path):
    if not config_path or not os.path.exists(config_path):
        return []
    try:
        with open(config_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        domains = data.get("blocked_domains", [])
        if isinstance(domains, list):
            return [str(d).strip().lower() for d in domains if isinstance(d, str) and d.strip()]
    except Exception:
        pass
    return []


def _extract_dotted(obj, dotted_key):
    cur = obj
    for part in dotted_key.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


class BridgeServer:
    def __init__(
        self,
        ws_port=WS_PORT,
        http_port=HTTP_PORT,
        host="127.0.0.1",
        token=None,
        token_path=TOKEN_FILE,
        config_path=CONFIG_FILE,
    ):
        self.host = host
        self.ws_port = ws_port
        self.http_port = http_port
        self.token_path = token_path
        self.config_path = config_path
        self.token = token or secrets.token_urlsafe(32)
        if self.token_path:
            _write_token_file(self.token_path, self.token)

        self.active_connections = {}
        self.pending_requests = {}

        self.event_seq = 0
        self.global_events = deque(maxlen=500)
        self.tab_events = defaultdict(lambda: deque(maxlen=300))
        self.event_cond = None

        self.tab_detach_reasons = {}
        self.tab_paused = {}

        self.ws_server = None
        self.http_runner = None
        self.actual_ws_port = ws_port
        self.actual_http_port = http_port
        self._stop_event = None

    def get_active_ws(self):
        """Return the most recently connected active extension websocket, if any."""
        for ws in reversed(list(self.active_connections.keys())):
            return ws
        return None

    def get_active_info(self):
        ws = self.get_active_ws()
        return self.active_connections.get(ws, {}) if ws else {}

    async def _record_event(self, data):
        if self.event_cond is None:
            self.event_cond = asyncio.Condition()
        self.event_seq += 1
        ev = {"seq": self.event_seq, "ts": time.time(), **data}
        self.global_events.append(ev)
        tab_id = ev.get("tabId")
        if isinstance(tab_id, int):
            self.tab_events[tab_id].append(ev)

        ev_type = ev.get("type")
        if isinstance(tab_id, int):
            if ev_type == "debugger_detached":
                self.tab_detach_reasons[tab_id] = ev.get("reason") or "detached"
            elif ev_type in ("tab_dragged_out", "stopped_by_user"):
                self.tab_detach_reasons[tab_id] = ev.get("reason") or ev_type
            elif ev_type == "tab_closed":
                self.tab_detach_reasons[tab_id] = "tab_closed"
            elif ev_type == "human_takeover":
                self.tab_paused[tab_id] = True
            elif ev_type == "human_resumed":
                self.tab_paused[tab_id] = False
            elif ev_type == "tab_opened":
                self.tab_detach_reasons.pop(tab_id, None)
                self.tab_paused[tab_id] = False

        async with self.event_cond:
            self.event_cond.notify_all()
        return ev

    async def _ws_process_request(self, _connection, request):
        origin = request.headers.get("Origin")
        if not origin or not EXTENSION_ORIGIN_RE.match(origin):
            return Response(
                403,
                "Forbidden",
                Headers([("Content-Type", "text/plain; charset=utf-8")]),
                b"Forbidden: invalid or missing extension Origin\n",
            )
        return None

    async def ws_handler(self, websocket):
        self.active_connections[websocket] = {}
        print(
            f"\n[Browser-Delegation] >>> Chrome 插件已成功连接！[ON] (活跃连接数: {len(self.active_connections)}) <<<",
            flush=True,
        )

        try:
            async for message in websocket:
                try:
                    data = json.loads(message)
                    req_id = data.get("id")
                    if req_id and req_id in self.pending_requests:
                        fut = self.pending_requests[req_id]
                        if not fut.done():
                            fut.set_result(data)
                        continue

                    msg_type = data.get("type")
                    if msg_type == "hello":
                        info = data.get("data", {})
                        self.active_connections[websocket] = info
                        print("[Browser-Delegation] 插件握手就绪:", info, flush=True)
                        domains = _load_blocked_domains(self.config_path)
                        if domains:
                            asyncio.create_task(self._push_blocked_domains(websocket, domains))
                    elif msg_type and msg_type != "ping":
                        await self._record_event(data)
                except Exception as e:
                    print("[Browser-Delegation] 解析插件消息异常:", e, flush=True)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            self.active_connections.pop(websocket, None)
            if not self.active_connections:
                print("\n[Browser-Delegation] >>> Chrome 插件已断开连接 [OFF] <<<", flush=True)
            else:
                print(
                    f"\n[Browser-Delegation] >>> 一个插件连接已断开，仍有 {len(self.active_connections)} 个活跃连接 [ON] <<<",
                    flush=True,
                )

    async def _push_blocked_domains(self, ws, domains):
        req_id = str(secrets.token_hex(8))
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self.pending_requests[req_id] = fut
        try:
            await ws.send(json.dumps({"id": req_id, "action": "set_blocked_domains", "domains": domains}))
            await asyncio.wait_for(fut, timeout=10)
        except Exception:
            pass
        finally:
            self.pending_requests.pop(req_id, None)

    async def call_extension(self, action, params=None, timeout=30):
        ws = self.get_active_ws()
        if not ws:
            raise web.HTTPBadRequest(
                text=json.dumps({"error": "Chrome 插件未连接，请确保 Chrome 已打开且插件处于开启状态！"}),
                content_type="application/json",
            )

        req_id = secrets.token_hex(16)
        msg = {"id": req_id, "action": action}
        if params:
            msg.update(params)

        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self.pending_requests[req_id] = fut

        try:
            await ws.send(json.dumps(msg))
            res = await asyncio.wait_for(fut, timeout=timeout)
            return res
        except asyncio.TimeoutError:
            raise web.HTTPGatewayTimeout(
                text=json.dumps({"error": "等待 Chrome 响应超时"}),
                content_type="application/json",
            )
        finally:
            self.pending_requests.pop(req_id, None)

    def _check_tab_attached(self, tab_id):
        if isinstance(tab_id, int) and tab_id in self.tab_detach_reasons:
            reason = self.tab_detach_reasons[tab_id]
            return {"success": False, "code": reason, "error": f"标签页 {tab_id} 已断开连接 ({reason})"}
        return None

    @web.middleware
    async def auth_middleware(self, request, handler):
        if "Origin" in request.headers:
            return web.json_response(
                {"error": "Cross-origin browser requests are forbidden"},
                status=403,
            )
        provided = request.headers.get("X-Bridge-Token", "")
        if not provided or not hmac.compare_digest(provided, self.token):
            return web.json_response(
                {"error": "Unauthorized: invalid or missing X-Bridge-Token"},
                status=401,
            )
        return await handler(request)

    async def handle_status(self, _request):
        is_online = self.get_active_ws() is not None
        return web.json_response({
            "version": VERSION,
            "connected": is_online,
            "connections": len(self.active_connections),
            "extension": self.get_active_info(),
            "last_seq": self.event_seq,
            "message": "Chrome 插件已连接 [ON]" if is_online else "Chrome 插件未连接 [OFF]",
        })

    async def handle_tabs(self, _request):
        res = await self.call_extension("list_tabs")
        return web.json_response(res)

    async def handle_open_tab(self, request):
        data = await request.json()
        params = {
            "url": data.get("url", "about:blank"),
            "active": data.get("active", False),
            "group_name": data.get("group_name", "🤖 AI 代操作进行中..."),
            "auto_dialog": data.get("auto_dialog", "dismiss"),
            "hud": data.get("hud", True),
            "hud_text": data.get("hud_text", "🤖 AI 操作中…"),
        }
        res = await self.call_extension("open_tab", params)
        tab_id = res.get("tabId")
        if res.get("success") and isinstance(tab_id, int):
            self.tab_detach_reasons.pop(tab_id, None)
            self.tab_paused[tab_id] = False
        return web.json_response(res)

    async def handle_attach_tab(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        res = await self.call_extension("attach_tab", {
            "tabId": tab_id,
            "group_name": data.get("group_name", "🤖 AI 代操作进行中..."),
            "auto_dialog": data.get("auto_dialog", "dismiss"),
            "hud": data.get("hud", True),
            "hud_text": data.get("hud_text", "🤖 AI 操作中…"),
        })
        if res.get("success") and isinstance(tab_id, int):
            self.tab_detach_reasons.pop(tab_id, None)
            self.tab_paused[tab_id] = False
        return web.json_response(res)

    async def handle_activate_tab(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        err = self._check_tab_attached(tab_id)
        if err:
            return web.json_response(err)
        res = await self.call_extension("activate_tab", {
            "tabId": tab_id,
            "focus_window": data.get("focus_window", True),
        })
        return web.json_response(res)

    async def handle_evaluate(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        err = self._check_tab_attached(tab_id)
        if err:
            return web.json_response(err)
        res = await self.call_extension("evaluate", {"tabId": tab_id, "script": data.get("script")})
        return web.json_response(res)

    async def handle_cdp(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        err = self._check_tab_attached(tab_id)
        if err:
            return web.json_response(err)
        res = await self.call_extension("cdp", {
            "tabId": tab_id,
            "method": data.get("method"),
            "params": data.get("params", {}),
        })
        return web.json_response(res)

    async def handle_detach_tab(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        res = await self.call_extension("detach_tab", {"tabId": tab_id})
        if isinstance(tab_id, int):
            self.tab_detach_reasons.pop(tab_id, None)
            self.tab_paused.pop(tab_id, None)
        return web.json_response(res)

    async def handle_close_tab(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        res = await self.call_extension("close_tab", {"tabId": tab_id})
        if isinstance(tab_id, int):
            self.tab_detach_reasons.pop(tab_id, None)
            self.tab_paused.pop(tab_id, None)
            self.tab_events.pop(tab_id, None)
        return web.json_response(res)

    async def handle_stop_all(self, _request):
        res = await self.call_extension("stop_all")
        return web.json_response(res)

    async def handle_set_hud(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        err = self._check_tab_attached(tab_id)
        if err:
            return web.json_response(err)
        res = await self.call_extension("set_hud", {
            "tabId": tab_id,
            "mode": data.get("mode", "working"),
            "text": data.get("text"),
            "reason": data.get("reason", ""),
            "ignore_input": data.get("ignore_input"),
        })
        return web.json_response(res)

    async def handle_set_blocked_domains(self, request):
        data = await request.json()
        domains = data.get("domains", [])
        res = await self.call_extension("set_blocked_domains", {"domains": domains})
        return web.json_response(res)

    async def handle_get_cookies(self, request):
        data = await request.json()
        res = await self.call_extension("get_cookies", {
            "tabId": data.get("tabId"),
            "url": data.get("url"),
        })
        return web.json_response(res)

    async def handle_events(self, request):
        tab_id_raw = request.query.get("tabId")
        since_seq = int(request.query.get("since_seq", "0"))
        if tab_id_raw is not None:
            source = self.tab_events.get(int(tab_id_raw), [])
        else:
            source = self.global_events
        events = [ev for ev in source if ev["seq"] > since_seq]
        return web.json_response({"events": events, "last_seq": self.event_seq})

    def _find_matching_event(self, tab_id, types, cdp_methods, since_seq, filt):
        source = self.tab_events.get(tab_id, []) if isinstance(tab_id, int) else self.global_events
        for ev in source:
            if ev["seq"] <= since_seq:
                continue
            if isinstance(tab_id, int) and ev.get("tabId") != tab_id:
                continue
            if types and ev.get("type") not in types:
                continue
            if cdp_methods:
                if ev.get("type") != "cdp_event" or ev.get("method") not in cdp_methods:
                    continue
            if filt:
                matched_filt = True
                for k, expected in filt.items():
                    actual = _extract_dotted(ev, k) if "." in k else ev.get(k)
                    if actual != expected:
                        matched_filt = False
                        break
                if not matched_filt:
                    continue
            return ev
        return None

    async def handle_wait_event(self, request):
        data = await request.json()
        tab_id = data.get("tabId")
        types = data.get("types")
        cdp_methods = data.get("cdp_methods")
        since_seq = int(data.get("since_seq") or 0)
        timeout = float(data.get("timeout") or 20.0)
        filt = data.get("filter")

        if self.event_cond is None:
            self.event_cond = asyncio.Condition()

        deadline = asyncio.get_running_loop().time() + max(0.0, timeout)
        async with self.event_cond:
            while True:
                ev = self._find_matching_event(tab_id, types, cdp_methods, since_seq, filt)
                if ev is not None:
                    return web.json_response({"matched": True, "event": ev, "last_seq": self.event_seq})
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    return web.json_response({"matched": False, "timeout": True, "last_seq": self.event_seq})
                try:
                    await asyncio.wait_for(self.event_cond.wait(), timeout=remaining)
                except asyncio.TimeoutError:
                    ev = self._find_matching_event(tab_id, types, cdp_methods, since_seq, filt)
                    if ev is not None:
                        return web.json_response({"matched": True, "event": ev, "last_seq": self.event_seq})
                    return web.json_response({"matched": False, "timeout": True, "last_seq": self.event_seq})

    async def handle_shutdown(self, _request):
        if self._stop_event is not None:
            self._stop_event.set()
        return web.json_response({"success": True})

    def create_app(self):
        app = web.Application(middlewares=[self.auth_middleware], client_max_size=32 * 1024 * 1024)
        app.router.add_get("/status", self.handle_status)
        app.router.add_get("/tabs", self.handle_tabs)
        app.router.add_get("/events", self.handle_events)
        app.router.add_post("/open_tab", self.handle_open_tab)
        app.router.add_post("/attach_tab", self.handle_attach_tab)
        app.router.add_post("/activate_tab", self.handle_activate_tab)
        app.router.add_post("/evaluate", self.handle_evaluate)
        app.router.add_post("/cdp", self.handle_cdp)
        app.router.add_post("/detach_tab", self.handle_detach_tab)
        app.router.add_post("/close_tab", self.handle_close_tab)
        app.router.add_post("/stop_all", self.handle_stop_all)
        app.router.add_post("/set_hud", self.handle_set_hud)
        app.router.add_post("/set_blocked_domains", self.handle_set_blocked_domains)
        app.router.add_post("/get_cookies", self.handle_get_cookies)
        app.router.add_post("/wait_event", self.handle_wait_event)
        app.router.add_post("/shutdown", self.handle_shutdown)
        return app

    async def start(self):
        self.event_cond = asyncio.Condition()
        self._stop_event = asyncio.Event()

        self.ws_server = await websockets.serve(
            self.ws_handler,
            self.host,
            self.ws_port,
            origins=[EXTENSION_ORIGIN_RE],
            process_request=self._ws_process_request,
            max_size=32 * 1024 * 1024,
        )
        if self.ws_server.sockets:
            self.actual_ws_port = self.ws_server.sockets[0].getsockname()[1]

        app = self.create_app()
        self.http_runner = web.AppRunner(app)
        await self.http_runner.setup()
        site = web.TCPSite(self.http_runner, self.host, self.http_port)
        await site.start()
        if site._server and site._server.sockets:
            self.actual_http_port = site._server.sockets[0].getsockname()[1]

        print(f"[Browser-Delegation] 启动 WebSocket 监听: ws://{self.host}:{self.actual_ws_port}", flush=True)
        print(f"[Browser-Delegation] 启动 HTTP 控制接口: http://{self.host}:{self.actual_http_port}", flush=True)

    async def stop(self):
        if self.ws_server is not None:
            self.ws_server.close()
            await self.ws_server.wait_closed()
            self.ws_server = None
        if self.http_runner is not None:
            await self.http_runner.cleanup()
            self.http_runner = None

    async def serve_forever(self):
        await self.start()
        try:
            await self._stop_event.wait()
        finally:
            await self.stop()


async def main():
    server = BridgeServer()
    await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
