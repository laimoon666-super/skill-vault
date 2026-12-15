"""LocalVideoDownloader — lightweight localhost companion server for Chrome/Edge MV3 extension."""

from __future__ import annotations

import concurrent.futures
import glob
import json
import logging
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

if sys.platform == "win32":
    import ctypes
    import winreg
else:
    ctypes = None  # type: ignore[assignment]
    winreg = None  # type: ignore[assignment]

BASE_DIR = Path(__file__).resolve().parent.parent
SERVER_DIR = Path(__file__).resolve().parent
CONFIG_PATH = SERVER_DIR / "config.json"
HISTORY_PATH = SERVER_DIR / "history.json"
LOG_PATH = SERVER_DIR / "server.log"
DEFAULT_DOWNLOAD_DIR = BASE_DIR / "downloads"

DIRECT_DOMAINS = (
    "bilibili.com",
    "b23.tv",
    "bilivideo.com",
    "douyin.com",
    "iesdouyin.com",
    "xiaohongshu.com",
    "xhslink.com",
    "kuaishou.com",
    "weibo.com",
    "ixigua.com",
    "acfun.cn",
    "iqiyi.com",
    "v.qq.com",
    "qq.com",
    "youku.com",
)

COMMON_PROXY_PORTS = (7897, 7890, 10809, 10808, 7891)

PROGRESS_RE = re.compile(
    r"\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+~?\s*([^\s]+)(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?"
)
DEST_RE = re.compile(r"\[download\]\s+Destination:\s+(.+)")
MERGER_RE = re.compile(r"\[(?:Merger|ExtractAudio|VideoConvertor|Fixup[^\]]*)\]")
ALREADY_RE = re.compile(r"\[download\]\s+(.+?)\s+has already been downloaded")


def setup_logger() -> logging.Logger:
    logger = logging.getLogger("lvd")
    logger.setLevel(logging.INFO)
    if not logger.handlers:
        handler = RotatingFileHandler(
            LOG_PATH, maxBytes=2 * 1024 * 1024, backupCount=3, encoding="utf-8"
        )
        fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
        handler.setFormatter(fmt)
        logger.addHandler(handler)
    return logger


LOGGER = setup_logger()
STATE_LOCK = threading.RLock()
TASKS: dict[str, dict[str, Any]] = {}
ACTIVE_PROCS: dict[str, subprocess.Popen[str]] = {}
CANCEL_REQUESTED: set[str] = set()
CONFIG: dict[str, Any] = {}
EXECUTOR: concurrent.futures.ThreadPoolExecutor | None = None
UPDATING_YTDLP = threading.Lock()


def default_config() -> dict[str, Any]:
    return {
        "host": "127.0.0.1",
        "port": 17899,
        "auth_token": secrets.token_hex(16),
        "download_dir": str(DEFAULT_DOWNLOAD_DIR),
        "proxy_mode": "auto",  # auto | always | never
        "proxy_url": "auto",
        "default_quality": "best",  # best | 1080 | 720 | audio
        "max_concurrent": 3,
    }


def load_config() -> dict[str, Any]:
    cfg = default_config()
    if CONFIG_PATH.exists():
        try:
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8-sig"))
            if isinstance(raw, dict):
                cfg.update(raw)
        except Exception as exc:
            LOGGER.error("Failed to read config.json: %s", exc)
    else:
        CONFIG_PATH.write_text(
            json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8"
        )
    # Enforce loopback host
    cfg["host"] = "127.0.0.1"
    cfg["port"] = int(cfg.get("port", 17899))
    cfg["max_concurrent"] = max(1, min(6, int(cfg.get("max_concurrent", 3))))
    dl_dir = Path(cfg.get("download_dir") or str(DEFAULT_DOWNLOAD_DIR))
    dl_dir.mkdir(parents=True, exist_ok=True)
    cfg["download_dir"] = str(dl_dir)
    return cfg


def save_config(new_cfg: dict[str, Any]) -> None:
    CONFIG_PATH.write_text(
        json.dumps(new_cfg, indent=2, ensure_ascii=False), encoding="utf-8"
    )


def load_history() -> None:
    if not HISTORY_PATH.exists():
        return
    try:
        items = json.loads(HISTORY_PATH.read_text(encoding="utf-8"))
        if isinstance(items, list):
            with STATE_LOCK:
                for item in items[-50:]:
                    if isinstance(item, dict) and item.get("id"):
                        if item.get("status") in ("queued", "downloading", "merging"):
                            item["status"] = "error"
                            item["error"] = "服务重启，任务已中断"
                        TASKS[item["id"]] = item
    except Exception as exc:
        LOGGER.warning("Failed to load history.json: %s", exc)


def persist_history() -> None:
    try:
        with STATE_LOCK:
            ordered = sorted(
                TASKS.values(), key=lambda x: x.get("created_at", 0), reverse=True
            )[:50]
        HISTORY_PATH.write_text(
            json.dumps(ordered, indent=2, ensure_ascii=False), encoding="utf-8"
        )
    except Exception as exc:
        LOGGER.warning("Failed to write history.json: %s", exc)


def find_ytdlp() -> str | None:
    venv_yt = BASE_DIR / ".venv" / "Scripts" / "yt-dlp.exe"
    if venv_yt.is_file():
        return str(venv_yt)
    return shutil.which("yt-dlp")


def find_ytdlp_python() -> str:
    venv_py = BASE_DIR / ".venv" / "Scripts" / "python.exe"
    if venv_py.is_file():
        return str(venv_py)
    return sys.executable


def find_ffmpeg() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        patterns = [
            os.path.join(
                local_app,
                "Microsoft",
                "WinGet",
                "Packages",
                "*FFmpeg*",
                "*",
                "bin",
                "ffmpeg.exe",
            ),
            os.path.join(
                local_app,
                "Microsoft",
                "WinGet",
                "Links",
                "ffmpeg.exe",
            ),
        ]
        for pat in patterns:
            matches = glob.glob(pat)
            if matches and os.path.isfile(matches[0]):
                return matches[0]
    for fallback in (r"C:\ffmpeg\bin\ffmpeg.exe", r"E:\ffmpeg\bin\ffmpeg.exe"):
        if os.path.isfile(fallback):
            return fallback
    return None


def find_js_runtime() -> tuple[str, str] | None:
    deno = shutil.which("deno")
    if deno:
        return ("deno", deno)
    node = shutil.which("node")
    if node:
        return ("node", node)
    pf_node = r"C:\Program Files\nodejs\node.exe"
    if os.path.isfile(pf_node):
        return ("node", pf_node)
    return None


def _tcp_open(host: str, port: int, timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _read_windows_system_proxy() -> str | None:
    if winreg is None:
        return None
    try:
        key_path = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings"
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key_path) as key:
            enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
            if int(enabled) != 1:
                return None
            server, _ = winreg.QueryValueEx(key, "ProxyServer")
            server = str(server).strip()
            if not server:
                return None
            # Handle semi-colon multi-protocol string like "http=127.0.0.1:7897;https=..."
            if "=" in server:
                parts = {}
                for seg in server.split(";"):
                    if "=" in seg:
                        k, v = seg.split("=", 1)
                        parts[k.strip().lower()] = v.strip()
                target = parts.get("https") or parts.get("http") or parts.get("socks")
            else:
                target = server
            if not target:
                return None
            if "://" not in target:
                target = f"http://{target}"
            return target
    except Exception:
        return None


def detect_local_proxy() -> str | None:
    for port in COMMON_PROXY_PORTS:
        if _tcp_open("127.0.0.1", port):
            return f"http://127.0.0.1:{port}"
    return _read_windows_system_proxy()


def is_direct_domain(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except Exception:
        return False
    return any(host == d or host.endswith("." + d) for d in DIRECT_DOMAINS)


def resolve_route(url: str, cfg: dict[str, Any]) -> tuple[str, str | None]:
    mode = str(cfg.get("proxy_mode", "auto")).lower()
    configured_url = str(cfg.get("proxy_url", "auto")).strip()
    if mode == "never":
        return ("direct", None)
    if mode == "auto" and is_direct_domain(url):
        return ("direct", None)

    proxy = None
    if configured_url and configured_url.lower() != "auto":
        proxy = configured_url
    else:
        proxy = detect_local_proxy()

    if proxy:
        return ("proxy", proxy)
    return ("direct", None)


def get_ytdlp_version(ytdlp_path: str | None) -> str:
    if not ytdlp_path:
        return "not_found"
    try:
        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        out = subprocess.check_output(
            [ytdlp_path, "--version"],
            text=True,
            timeout=5,
            creationflags=flags,
        )
        return out.strip()
    except Exception:
        return "unknown"


def find_ytdlp_cmd() -> list[str] | None:
    venv_py = BASE_DIR / ".venv" / "Scripts" / "python.exe"
    venv_yt = BASE_DIR / ".venv" / "Scripts" / "yt-dlp.exe"
    if venv_py.is_file() and venv_yt.is_file():
        return [str(venv_py), "-X", "utf8", "-m", "yt_dlp"]
    ytdlp = find_ytdlp()
    if ytdlp:
        return [ytdlp]
    return None


def kill_process_tree(proc: subprocess.Popen[str]) -> None:
    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=5,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            return
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass


def _quality_args(quality: str) -> list[str]:
    q = (quality or "best").lower()
    if q == "audio":
        return [
            "-f",
            "ba[url!*=mcdn.bilivideo.cn][url!*=szbdyd.com]/ba/b",
            "-x",
            "--audio-format",
            "mp3",
            "--audio-quality",
            "0",
        ]
    if q == "1080":
        return [
            "-f",
            "bv*[height<=1080][url!*=mcdn.bilivideo.cn][url!*=szbdyd.com]+ba[url!*=mcdn.bilivideo.cn][url!*=szbdyd.com]/bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b",
            "-S",
            "res,vcodec:h264",
            "--merge-output-format",
            "mp4",
        ]
    if q == "720":
        return [
            "-f",
            "bv*[height<=720][url!*=mcdn.bilivideo.cn][url!*=szbdyd.com]+ba[url!*=mcdn.bilivideo.cn][url!*=szbdyd.com]/bv*[height<=720]+ba/b[height<=720]/bv*+ba/b",
            "-S",
            "res,vcodec:h264",
            "--merge-output-format",
            "mp4",
        ]
    return [
        "-f",
        "bv*[url!*=mcdn.bilivideo.cn][url!*=szbdyd.com]+ba[url!*=mcdn.bilivideo.cn][url!*=szbdyd.com]/bv*+ba/b",
        "-S",
        "res,vcodec:h264",
        "--merge-output-format",
        "mp4",
    ]


def _clean_env_for_direct() -> dict[str, str]:
    env = os.environ.copy()
    for k in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ):
        env.pop(k, None)
    return env


def run_download_task(
    task_id: str,
    url: str,
    quality: str,
    title_hint: str,
    cookies_netscape: str | None,
    allow_playlist: bool,
) -> None:
    with STATE_LOCK:
        if task_id in CANCEL_REQUESTED:
            TASKS[task_id]["status"] = "cancelled"
            TASKS[task_id]["finished_at"] = time.time()
            persist_history()
            return
        cfg = dict(CONFIG)

    ytdlp_cmd = find_ytdlp_cmd()
    if not ytdlp_cmd:
        with STATE_LOCK:
            TASKS[task_id]["status"] = "error"
            TASKS[task_id]["error"] = "未找到 yt-dlp，请先运行 install.ps1"
            TASKS[task_id]["finished_at"] = time.time()
        persist_history()
        return

    ffmpeg = find_ffmpeg()
    js_rt = find_js_runtime()
    dl_dir = Path(cfg["download_dir"])
    dl_dir.mkdir(parents=True, exist_ok=True)
    route, proxy = resolve_route(url, cfg)

    with STATE_LOCK:
        TASKS[task_id]["status"] = "downloading"
        TASKS[task_id]["route"] = route
        TASKS[task_id]["proxy_used"] = proxy or ""

    cookie_tmp_path: str | None = None
    final_path: str | None = None
    last_dest: str | None = None
    error_tail: list[str] = []

    try:
        cmd: list[str] = [
            *ytdlp_cmd,
            "--newline",
            "--progress",
            "--windows-filenames",
            "--concurrent-fragments",
            "4",
            "--socket-timeout",
            "15",
            "--retries",
            "3",
            "--no-warnings",
        ]
        if not allow_playlist:
            cmd.append("--no-playlist")
        if ffmpeg:
            cmd.extend(["--ffmpeg-location", str(Path(ffmpeg).parent)])
        if js_rt:
            cmd.extend(["--js-runtimes", f"{js_rt[0]}:{js_rt[1]}"])

        cmd.extend(_quality_args(quality))
        cmd.extend(
            [
                "-o",
                str(dl_dir / "%(title).120B [%(id)s].%(ext)s"),
                "--print",
                "after_move:LVD_FINAL_PATH:%(filepath)s",
                "--print",
                "before_dl:LVD_TITLE:%(title)s",
            ]
        )

        if cookies_netscape and cookies_netscape.strip():
            fd, cookie_tmp_path = tempfile.mkstemp(prefix="lvd_ck_", suffix=".txt")
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
                f.write(cookies_netscape)
            cmd.extend(["--cookies", cookie_tmp_path])

        if route == "proxy" and proxy:
            cmd.extend(["--proxy", proxy])
            env = os.environ.copy()
        else:
            cmd.extend(["--proxy", ""])
            env = _clean_env_for_direct()

        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"

        cmd.append(url)
        LOGGER.info("Task %s starting: url=%s quality=%s route=%s", task_id, url, quality, route)

        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            creationflags=flags,
        )
        with STATE_LOCK:
            ACTIVE_PROCS[task_id] = proc

        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue

            if line.startswith("LVD_TITLE:"):
                parsed_title = line[len("LVD_TITLE:") :].strip()
                if parsed_title and parsed_title != "NA":
                    with STATE_LOCK:
                        TASKS[task_id]["title"] = parsed_title
                continue

            if line.startswith("LVD_FINAL_PATH:"):
                final_path = line[len("LVD_FINAL_PATH:") :].strip()
                continue

            m_dest = DEST_RE.match(line)
            if m_dest:
                last_dest = m_dest.group(1).strip()
                continue

            m_already = ALREADY_RE.match(line)
            if m_already:
                last_dest = m_already.group(1).strip()
                continue

            m_prog = PROGRESS_RE.search(line)
            if m_prog:
                pct = float(m_prog.group(1))
                size = m_prog.group(2) or ""
                speed = m_prog.group(3) or ""
                eta = m_prog.group(4) or ""
                with STATE_LOCK:
                    t = TASKS[task_id]
                    t["percent"] = min(100.0, pct)
                    if size:
                        t["size"] = size
                    if speed:
                        t["speed"] = speed
                    if eta:
                        t["eta"] = eta
                continue

            if MERGER_RE.search(line):
                with STATE_LOCK:
                    TASKS[task_id]["status"] = "merging"
                    TASKS[task_id]["percent"] = 99.0
                continue

            if "ERROR:" in line or "WARNING:" in line:
                error_tail.append(line)
                if len(error_tail) > 8:
                    error_tail.pop(0)

        rc = proc.wait()

        with STATE_LOCK:
            ACTIVE_PROCS.pop(task_id, None)
            cancelled = task_id in CANCEL_REQUESTED
            CANCEL_REQUESTED.discard(task_id)
            t = TASKS[task_id]
            if cancelled:
                t["status"] = "cancelled"
                t["finished_at"] = time.time()
            elif rc == 0:
                resolved = final_path or last_dest or ""
                if resolved and not os.path.isfile(resolved):
                    # Try matching stem if extension changed during remux
                    stem = Path(resolved).stem
                    candidates = list(dl_dir.glob(f"{glob.escape(stem)}.*"))
                    if candidates:
                        resolved = str(candidates[0])
                t["status"] = "finished"
                t["percent"] = 100.0
                t["speed"] = ""
                t["eta"] = "00:00"
                t["filepath"] = resolved
                t["filename"] = Path(resolved).name if resolved else t.get("filename", "")
                if resolved and os.path.isfile(resolved):
                    t["size_bytes"] = os.path.getsize(resolved)
                    t["size"] = format_bytes(t["size_bytes"])
                t["finished_at"] = time.time()
                LOGGER.info("Task %s finished: file=%s", task_id, t.get("filename"))
            else:
                t["status"] = "error"
                err_msg = next(
                    (l for l in reversed(error_tail) if "ERROR:" in l),
                    error_tail[-1] if error_tail else f"yt-dlp 退出码 {rc}",
                )
                if "Sign in to confirm" in err_msg:
                    err_msg = "YouTube 触发人机校验：请先在浏览器登录 YouTube（推荐小号）后再试"
                elif "412" in err_msg:
                    err_msg = "B 站返回 412：请先确认代理模式为自动直连，并在浏览器刷新/登录 B 站后再试"
                t["error"] = err_msg[:300]
                t["finished_at"] = time.time()
                LOGGER.warning("Task %s failed (rc=%s): %s", task_id, rc, t["error"])

        persist_history()
    except Exception as exc:
        LOGGER.exception("Task %s crashed: %s", task_id, exc)
        with STATE_LOCK:
            ACTIVE_PROCS.pop(task_id, None)
            TASKS[task_id]["status"] = "error"
            TASKS[task_id]["error"] = str(exc)[:300]
            TASKS[task_id]["finished_at"] = time.time()
        persist_history()
    finally:
        if cookie_tmp_path and os.path.exists(cookie_tmp_path):
            try:
                os.unlink(cookie_tmp_path)
            except OSError:
                pass


def format_bytes(num_bytes: int) -> str:
    val = float(max(0, num_bytes))
    for unit in ("B", "KB", "MB", "GB"):
        if val < 1024.0 or unit == "GB":
            return f"{val:.2f}{unit}" if unit != "B" else f"{int(val)}B"
        val /= 1024.0
    return f"{num_bytes}B"


def open_in_explorer(target_file: Path | None, fallback_dir: Path) -> None:
    """Open Windows Explorer and highlight target_file, avoiding quote issues on /select,."""
    fallback_dir.mkdir(parents=True, exist_ok=True)
    if target_file is not None and target_file.is_file():
        resolved = target_file.resolve()
        if ctypes is not None:
            pidl = None
            coinit_ok = False
            try:
                ole32 = ctypes.windll.ole32
                shell32 = ctypes.windll.shell32
                shell32.ILCreateFromPathW.argtypes = [ctypes.c_wchar_p]
                shell32.ILCreateFromPathW.restype = ctypes.c_void_p
                shell32.SHOpenFolderAndSelectItems.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_uint,
                    ctypes.c_void_p,
                    ctypes.c_uint,
                ]
                shell32.SHOpenFolderAndSelectItems.restype = ctypes.c_long
                shell32.ILFree.argtypes = [ctypes.c_void_p]
                shell32.ILFree.restype = None

                hr_co = ole32.CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED
                coinit_ok = hr_co in (0, 1)
                pidl = shell32.ILCreateFromPathW(str(resolved))
                if pidl:
                    hr = shell32.SHOpenFolderAndSelectItems(pidl, 0, None, 0)
                    if hr == 0:
                        return
                    LOGGER.warning("SHOpenFolderAndSelectItems returned hr=%s", hex(hr & 0xFFFFFFFF))
            except Exception as exc:
                LOGGER.warning("SHOpenFolderAndSelectItems failed, falling back to explorer CLI: %s", exc)
            finally:
                if pidl:
                    try:
                        ctypes.windll.shell32.ILFree(pidl)
                    except Exception:
                        pass
                if coinit_ok:
                    try:
                        ctypes.windll.ole32.CoUninitialize()
                    except Exception:
                        pass
        # Fallback: pass raw command string so /select, is NOT wrapped inside quotes with the path
        subprocess.Popen(f'explorer.exe /select,"{resolved}"')
        return

    os.startfile(str(fallback_dir.resolve()))


def is_within_dir(target: Path, parent: Path) -> bool:
    try:
        target.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


class RequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress noisy console logging
        return

    def _cors_origin(self) -> str | None:
        origin = self.headers.get("Origin", "")
        if origin.startswith("chrome-extension://") or origin.startswith("edge-extension://"):
            return origin
        return None

    def _send_json(self, code: int, payload: Any) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        origin = self._cors_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(raw)

    def _check_auth(self) -> bool:
        expected = CONFIG.get("auth_token", "")
        provided = self.headers.get("X-Auth-Token", "")
        if not expected or not secrets.compare_digest(provided, expected):
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return False
        return True

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0 or length > 2 * 1024 * 1024:
            return {}
        data = self.rfile.read(length)
        parsed = json.loads(data.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else {}

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        origin = self._cors_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Auth-Token")
            self.send_header("Access-Control-Max-Age", "600")
            self.send_header("Vary", "Origin")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/health":
            ytdlp = find_ytdlp()
            ffmpeg = find_ffmpeg()
            js_rt = find_js_runtime()
            self._send_json(
                200,
                {
                    "ok": True,
                    "version": "1.0.0",
                    "ytdlp_found": bool(ytdlp),
                    "ytdlp_version": get_ytdlp_version(ytdlp),
                    "ffmpeg_found": bool(ffmpeg),
                    "js_runtime": js_rt[0] if js_rt else None,
                    "proxy_detected": detect_local_proxy(),
                    "download_dir": CONFIG.get("download_dir"),
                    "proxy_mode": CONFIG.get("proxy_mode", "auto"),
                    "default_quality": CONFIG.get("default_quality", "best"),
                },
            )
            return

        if not self._check_auth():
            return

        if path == "/api/config":
            safe_cfg = {
                "download_dir": CONFIG["download_dir"],
                "proxy_mode": CONFIG["proxy_mode"],
                "proxy_url": CONFIG["proxy_url"],
                "default_quality": CONFIG["default_quality"],
                "max_concurrent": CONFIG["max_concurrent"],
                "proxy_detected": detect_local_proxy(),
            }
            self._send_json(200, {"ok": True, "config": safe_cfg})
            return

        if path == "/api/tasks":
            with STATE_LOCK:
                items = sorted(
                    TASKS.values(), key=lambda x: x.get("created_at", 0), reverse=True
                )[:50]
            self._send_json(200, {"ok": True, "tasks": items})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if not self._check_auth():
            return

        path = urllib.parse.urlparse(self.path).path
        try:
            body = self._read_json_body()
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"Invalid JSON: {exc}"})
            return

        if path == "/api/download":
            url = str(body.get("url", "")).strip()
            if not (url.startswith("http://") or url.startswith("https://")):
                self._send_json(400, {"ok": False, "error": "仅支持 http/https 视频链接"})
                return
            quality = str(body.get("quality") or CONFIG.get("default_quality", "best"))
            title_hint = str(body.get("title") or url)[:150]
            cookies_netscape = body.get("cookies_netscape")
            if cookies_netscape is not None and not isinstance(cookies_netscape, str):
                cookies_netscape = None
            allow_playlist = bool(body.get("allow_playlist", False))

            task_id = uuid.uuid4().hex[:12]
            route, _ = resolve_route(url, CONFIG)
            task = {
                "id": task_id,
                "url": url,
                "title": title_hint,
                "quality": quality,
                "status": "queued",
                "percent": 0.0,
                "speed": "",
                "eta": "",
                "size": "",
                "filename": "",
                "filepath": "",
                "route": route,
                "error": "",
                "created_at": time.time(),
                "finished_at": None,
            }
            with STATE_LOCK:
                TASKS[task_id] = task
            assert EXECUTOR is not None
            EXECUTOR.submit(
                run_download_task,
                task_id,
                url,
                quality,
                title_hint,
                cookies_netscape,
                allow_playlist,
            )
            self._send_json(200, {"ok": True, "task": task})
            return

        if path == "/api/tasks/cancel":
            task_id = str(body.get("id", "")).strip()
            with STATE_LOCK:
                if task_id not in TASKS:
                    self._send_json(404, {"ok": False, "error": "任务不存在"})
                    return
                CANCEL_REQUESTED.add(task_id)
                proc = ACTIVE_PROCS.get(task_id)
                if proc and proc.poll() is None:
                    kill_process_tree(proc)
                else:
                    if TASKS[task_id]["status"] == "queued":
                        TASKS[task_id]["status"] = "cancelled"
                        TASKS[task_id]["finished_at"] = time.time()
            persist_history()
            self._send_json(200, {"ok": True})
            return

        if path == "/api/tasks/clear":
            with STATE_LOCK:
                to_keep = {
                    k: v
                    for k, v in TASKS.items()
                    if v.get("status") in ("queued", "downloading", "merging")
                }
                TASKS.clear()
                TASKS.update(to_keep)
            persist_history()
            self._send_json(200, {"ok": True})
            return

        if path == "/api/config":
            with STATE_LOCK:
                if "download_dir" in body and str(body["download_dir"]).strip():
                    new_dir = Path(str(body["download_dir"]).strip())
                    new_dir.mkdir(parents=True, exist_ok=True)
                    CONFIG["download_dir"] = str(new_dir)
                if body.get("proxy_mode") in ("auto", "always", "never"):
                    CONFIG["proxy_mode"] = body["proxy_mode"]
                if "proxy_url" in body and str(body["proxy_url"]).strip():
                    CONFIG["proxy_url"] = str(body["proxy_url"]).strip()
                if body.get("default_quality") in ("best", "1080", "720", "audio"):
                    CONFIG["default_quality"] = body["default_quality"]
                save_config(CONFIG)
            self._send_json(200, {"ok": True, "config": CONFIG})
            return

        if path == "/api/open-folder":
            dl_dir = Path(CONFIG["download_dir"])
            req_path = str(body.get("filepath", "")).strip()
            if sys.platform != "win32":
                self._send_json(400, {"ok": False, "error": "仅支持 Windows"})
                return
            try:
                target_file: Path | None = None
                if req_path:
                    p = Path(req_path)
                    if p.is_file() and is_within_dir(p, dl_dir):
                        target_file = p
                open_in_explorer(target_file, dl_dir)
                self._send_json(200, {"ok": True})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if path == "/api/update-ytdlp":
            if not UPDATING_YTDLP.acquire(blocking=False):
                self._send_json(409, {"ok": False, "error": "yt-dlp 正在升级中"})
                return
            try:
                py_exe = find_ytdlp_python()
                proxy = detect_local_proxy()
                env = os.environ.copy()
                if proxy:
                    env["HTTP_PROXY"] = proxy
                    env["HTTPS_PROXY"] = proxy
                flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
                proc = subprocess.run(
                    [py_exe, "-m", "pip", "install", "-U", "yt-dlp[default,curl-cffi]"],
                    capture_output=True,
                    text=True,
                    timeout=180,
                    env=env,
                    creationflags=flags,
                )
                ver = get_ytdlp_version(find_ytdlp())
                if proc.returncode == 0:
                    self._send_json(200, {"ok": True, "ytdlp_version": ver})
                else:
                    self._send_json(
                        500,
                        {
                            "ok": False,
                            "error": (proc.stderr or proc.stdout)[-300:],
                            "ytdlp_version": ver,
                        },
                    )
            finally:
                UPDATING_YTDLP.release()
            return

        self._send_json(404, {"ok": False, "error": "Not found"})


def main() -> None:
    global CONFIG, EXECUTOR
    CONFIG = load_config()
    load_history()
    EXECUTOR = concurrent.futures.ThreadPoolExecutor(
        max_workers=CONFIG["max_concurrent"]
    )
    server = ThreadingHTTPServer((CONFIG["host"], CONFIG["port"]), RequestHandler)
    LOGGER.info(
        "LocalVideoDownloader server listening on http://%s:%s (download_dir=%s)",
        CONFIG["host"],
        CONFIG["port"],
        CONFIG["download_dir"],
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        EXECUTOR.shutdown(wait=False)


if __name__ == "__main__":
    main()
