#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""人生日历 · 桌面壳

把网页（index.html + assets/）包成 Windows 桌面应用：
  - 内嵌静态服务（127.0.0.1 随机端口，逻辑沿用 serve.py）
  - pywebview(Edge WebView2) 渲染窗口
  - LifeBridge：给网页的原生能力桥（文件选择/读写/自更新）

启动参数：
  python main.py                      正常启动
  python main.py --cleanup A B        启动前清理更新残留（旧目录、临时安装包）
  python main.py --skip-fixup         跳过安装目录归一/归位（更新/改名脚本重启时用，防循环）
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import mimetypes
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.parse

APP_NAME = "人生日历"
APP_ID = "LifeCalendar"

# pywebview 在 Windows 依赖 .NET Framework 4.7.2+（pythonnet + WinForms）。
# 启动前做一次版本检测，缺失时给出中文说明而不是英文崩溃弹窗。
MIN_NETFX_RELEASE = 461808  # .NET Framework 4.7.2


def _webview():
    """惰性导入：pythonnet 会在这里加载 .NET，失败由 main() 统一提示。"""
    import webview

    return webview

VERSION = "0.0.0"
VERSION_URL = "https://pass-you.github.io/life/release/version.json"

# 资源目录：PyInstaller onedir 把 datas 放进 _internal（sys._MEIPASS），
# 只认 exe 同级目录会读不到 index.html；源码运行时在项目根。
if getattr(sys, "frozen", False):
    RESOURCE_DIR = Path(getattr(sys, "_MEIPASS", None) or Path(sys.executable).resolve().parent)
    VERSION_FILE = RESOURCE_DIR / "version.json"
else:
    RESOURCE_DIR = Path(__file__).resolve().parent.parent
    VERSION_FILE = Path(__file__).resolve().parent / "version.json"

if VERSION_FILE.is_file():
    try:
        VERSION = json.loads(VERSION_FILE.read_text(encoding="utf-8"))["version"]
    except Exception:
        pass

# 投屏枢纽与 serve.py 共用 cast_hub.py（项目根 / 打包后在资源目录）。
if str(RESOURCE_DIR) not in sys.path:
    sys.path.insert(0, str(RESOURCE_DIR))
import cast_hub


def cast_hub_instance():
    return cast_hub.get_hub(CAST_CODE_FILE, socket.gethostname())

CONFIG_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) / APP_ID
CONFIG_FILE = CONFIG_DIR / "config.json"

CAST_CODE_FILE = CONFIG_DIR / "cast-code"


def load_config() -> dict:
    try:
        return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_config(cfg: dict) -> None:
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        CONFIG_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass


# ---------------- 脱敏诊断（默认关闭，只存本机，绝不上传） ----------------

_DIAG_ON = None  # 惰性读 config；op_diag_set 更新缓存并落盘


def diag_enabled() -> bool:
    global _DIAG_ON
    if _DIAG_ON is None:
        _DIAG_ON = bool(load_config().get("diagOn"))
    return _DIAG_ON


def set_diag_enabled(on: bool) -> None:
    global _DIAG_ON
    _DIAG_ON = bool(on)
    cfg = load_config()
    cfg["diagOn"] = _DIAG_ON
    save_config(cfg)


def diag_log_line(line: str) -> None:
    """行式诊断日志（仿 Velopack 共享日志）：1MB 轮转，只存本机。

    行内容来自网页侧白名单打点（枚举名 + 数值），这里再剥控制字符并截长，
    双保险防异常原文 / 路径混入。
    """
    if not diag_enabled():
        return
    clean = "".join(ch for ch in str(line) if ch.isprintable())[:500]
    if not clean:
        return
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        path = CONFIG_DIR / "diag.log"
        mode = "w" if path.is_file() and path.stat().st_size > 1048576 else "a"
        with open(path, mode, encoding="utf-8") as fh:
            fh.write(clean + "\n")
    except OSError:
        pass


# ---------------- 本机页面源校验（对齐 serve.py 的 LOCAL_ORIGIN） ----------------

LOCAL_ORIGIN = None  # 惰性编译，见 _local_origin_re()
LOCAL_PAGE_ORIGIN = ""  # 内嵌静态服务的页面源 http://127.0.0.1:<port>，start_server 绑定后写入


def _local_origin_re():
    global LOCAL_ORIGIN
    if LOCAL_ORIGIN is None:
        import re
        # 不认 Origin:null：沙盒 iframe 会冒充本机身份；无 Origin 的本机脚本仍放行。
        LOCAL_ORIGIN = re.compile(r"^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$", re.I)
    return LOCAL_ORIGIN


def _local_page_ok(origin: str) -> bool:
    """Origin 是否为本机页面：无 Origin（本机脚本）或回环页面源；null / 外部源一律拒绝。"""
    origin = (origin or "").strip()
    if not origin:
        return True
    if LOCAL_PAGE_ORIGIN and origin == LOCAL_PAGE_ORIGIN:
        return True
    return bool(_local_origin_re().match(origin))


# ---------------- 局域网音乐互取（只读音频，配对码鉴权） ----------------

LAN_MUSIC_PORT = 8766
MUSIC_NAME_RE = None  # 惰性编译，见 _music_name_re()
MUSIC_BASE_DIR: Path = RESOURCE_DIR  # Bridge 连接 MD 后更新为其所在目录


def _music_name_re():
    global MUSIC_NAME_RE
    if MUSIC_NAME_RE is None:
        import re
        MUSIC_NAME_RE = re.compile(
            r"[0-9a-f]{16}\.(mp3|m4a|aac|flac|ogg|opus|wav|webm|jpg|png|webp"
            r"|epub|pdf|mobi|azw3|fb2|cbz|txt|md"
            r"|mp4|mov|m4v|mkv|srt|vtt|ass|zip)")
    return MUSIC_NAME_RE


def music_pair_key() -> str:
    import re
    import secrets
    key_file = CONFIG_DIR / "music-key"
    try:
        value = key_file.read_text(encoding="utf-8").strip()
        if re.fullmatch(r"[0-9]{6}", value):
            return value
    except OSError:
        pass
    # 旧 16 位码不再识别：升级后换新 6 位码并覆写。
    value = "%06d" % secrets.randbelow(1000000)
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        key_file.write_text(value, encoding="utf-8")
    except OSError:
        pass
    return value


def lan_addresses(port: int) -> list:
    out = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and ip not in [a.split(":")[0] for a in out]:
                out.append("%s:%d" % (ip, port))
    except OSError:
        pass
    return out


def music_dir_candidates() -> list:
    """MD 同目录 + 资源目录下的所有 *.music / *.ebooks 文件夹（换 MD 前的库也能被拉取）。"""
    bases = []
    for base in (MUSIC_BASE_DIR, RESOURCE_DIR):
        if base not in bases:
            bases.append(base)
    folders = []
    for base in bases:
        try:
            for entry in base.iterdir():
                if entry.is_dir() and (entry.name.endswith(".music") or entry.name.endswith(".ebooks")) and entry not in folders:
                    folders.append(entry)
        except OSError:
            pass
    return folders


def find_music_file(name: str):
    if not _music_name_re().fullmatch(name):
        return None
    for folder in music_dir_candidates():
        # 书籍库分类子目录（ebooks/ 本体、pictures/ 封面）、旧分类 files/covers 与旧版平铺位置都找。
        for target in (folder / "ebooks" / name, folder / "pictures" / name,
                       folder / name, folder / "files" / name, folder / "covers" / name):
            if target.is_file():
                return target
    return None


class MusicLanHandler(BaseHTTPRequestHandler):
    """局域网只读音乐接口：list / file（Range），凭 X-Music-Key 配对码访问。"""

    server_version = "LifeCalendarMusic/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args) -> None:  # noqa: N802
        pass

    def _json(self, status, payload, cors=False):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if cors:
            # ACAO 不再反射任意 Origin：只放行本机页面源；对端凭配对码取数据，读响应不需要 ACAO。
            origin = (self.headers.get("Origin") or "").strip()
            if _local_page_ok(origin):
                self.send_header("Access-Control-Allow-Origin", origin or "*")
                if origin:
                    self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
        self.end_headers()
        self.wfile.write(body)

    def _auth(self) -> bool:
        import secrets as _secrets
        remote = self.client_address[0] if self.client_address else ""
        key = (self.headers.get("X-Music-Key") or "").strip()
        if key and _secrets.compare_digest(key, music_pair_key()):
            return True
        # 回环不再无条件直通：本机恶意网页也来自 127.0.0.1，须确认 Origin 是本服务自己的页面源。
        if remote in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            origin = (self.headers.get("Origin") or "").strip()
            if not origin or origin == LOCAL_PAGE_ORIGIN:
                return True
            self._json(403, {"error": "只允许本机页面访问音乐库"}, cors=True)
            return False
        self._json(403, {"error": "配对码不正确或缺失"}, cors=True)
        return False

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        # 预检同样不反射任意 Origin：非本机页面源不给 ACAO，跨站带 X-Music-Key 的预检直接失败。
        origin = (self.headers.get("Origin") or "").strip()
        if _local_page_ok(origin):
            self.send_header("Access-Control-Allow-Origin", origin or "*")
            if origin:
                self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "X-Music-Key, Range")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle(True)

    def do_GET(self) -> None:  # noqa: N802
        self._handle(False)

    def _handle(self, head_only: bool) -> None:
        import urllib.parse
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        if path not in ("/api/music/list", "/api/music/file", "/api/music/info",
                        "/api/cast/info", "/api/cast/hub"):
            self._json(404, {"error": "not found"}, cors=True)
            return
        if path == "/api/music/info":
            self._json(200, {"ok": True, "serve": True}, cors=True)
            return
        if path == "/api/cast/info":
            self._json(200, cast_hub_instance().info_payload(
                False, LAN_MUSIC_PORT, lan_addresses(LAN_MUSIC_PORT)), cors=True)
            return
        if path == "/api/cast/hub":
            if cast_hub.is_upgrade(self.headers):
                cast_hub_instance().serve_ws(self.rfile, self.wfile, self.connection,
                                             self.headers, self.client_address, False)
                self.close_connection = True
                return
            self._json(400, {"error": "需要 WebSocket 升级"}, cors=True)
            return
        if not self._auth():
            return
        query = urllib.parse.parse_qs(parsed.query)
        if path == "/api/music/list":
            files = {}
            for folder in music_dir_candidates():
                try:
                    for entry in folder.iterdir():
                        if entry.is_file() and _music_name_re().fullmatch(entry.name):
                            files.setdefault(entry.name, {"size": entry.stat().st_size, "sub": ""})
                        elif entry.is_dir() and entry.name in ("ebooks", "pictures", "files", "covers"):
                            for sub in entry.iterdir():
                                if sub.is_file() and _music_name_re().fullmatch(sub.name):
                                    files.setdefault(sub.name, {"size": sub.stat().st_size, "sub": entry.name})
                except OSError:
                    pass
            self._json(200, {"ok": True, "files": [
                {"name": name, "size": info["size"], "sub": info["sub"]}
                for name, info in sorted(files.items())]}, cors=True)
            return
        name = (query.get("name") or [""])[0]
        target = find_music_file(name)
        if target is None:
            self._json(404, {"error": "找不到音频文件"}, cors=True)
            return
        mime = Bridge.MUSIC_MIME.get(target.suffix.lower().lstrip("."), "application/octet-stream")
        size = target.stat().st_size
        start, end, status = 0, size - 1, 200
        import re
        match = re.fullmatch(r"bytes=(\d*)-(\d*)", (self.headers.get("Range") or "").strip())
        if match and (match.group(1) or match.group(2)):
            if match.group(1):
                start = int(match.group(1))
                end = min(int(match.group(2)), size - 1) if match.group(2) else size - 1
            else:
                start = max(0, size - int(match.group(2)))
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", "bytes */%d" % size)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = 206
        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "private, max-age=31536000, immutable")
        # 音频响应的 ACAO 与 _json 同一判定：不反射外部 Origin。
        origin = (self.headers.get("Origin") or "").strip()
        if _local_page_ok(origin):
            self.send_header("Access-Control-Allow-Origin", origin or "*")
            if origin:
                self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
        if status == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.end_headers()
        if head_only:
            return
        try:
            with open(target, "rb") as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(256 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass


def start_lan_music_server():
    """独立端口只读音频；绑定失败不影响桌面壳。返回 server 或 None。"""
    try:
        server = LocalServer(("0.0.0.0", LAN_MUSIC_PORT), MusicLanHandler)
    except OSError as exc:
        log_line("局域网音乐端口 %d 不可用：%r" % (LAN_MUSIC_PORT, exc))
        return None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    cast_hub_instance().lan_port = LAN_MUSIC_PORT
    return server


# ---------------- 内嵌静态服务（沿 serve.py 的实现） ----------------


class Handler(BaseHTTPRequestHandler):
    server_version = "LifeCalendarDesktop/" + VERSION
    protocol_version = "HTTP/1.1"
    base_dir: Path = RESOURCE_DIR

    def log_message(self, fmt, *args) -> None:  # noqa: N802
        # log_request 的参数是 (path, status, size)：状态码在 args[1]，判 args[0] 永远记不到错误。
        if len(args) > 1 and isinstance(args[1], str) and args[1].startswith(("4", "5")):
            sys.stderr.write("%s - %s\n" % (self.log_date_time_string(), fmt % args))

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path == "/":
            path = "/index.html"
        if path.startswith("/api/cast/"):
            self.handle_cast(path)
            return
        # 浏览器对中文路径（如「人生日历.assets/…」）做百分号编码，先解码再落盘定位。
        target = (self.base_dir / urllib.parse.unquote(path.lstrip("/"))).resolve()
        try:
            inside = os.path.commonpath([str(self.base_dir), str(target)]) == str(self.base_dir)
        except ValueError:
            inside = False
        if not inside:
            self.send_json(404, {"error": "not found"})
            return
        # 点文件（.run/ 配对码、.git/ 等）绝不外发：源码运行时可被 GET 窃取配对码。
        if any(part.startswith(".") for part in target.relative_to(self.base_dir).parts):
            self.send_json(404, {"error": "not found"})
            return
        if not target.is_file():
            self.send_json(404, {"error": "not found"})
            return
        content_type = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "image/svg+xml"):
            if "charset" not in content_type:
                content_type += "; charset=utf-8"
        try:
            body = target.read_bytes()
            stat = target.stat()
        except OSError:
            self.send_json(404, {"error": "not found"})
            return
        etag = '"%x-%x"' % (int(stat.st_mtime * 1000), stat.st_size)
        if (self.headers.get("If-None-Match") or "").strip() == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Vary", "Accept-Encoding")
            self.end_headers()
            return
        compressible = content_type.startswith("text/") or content_type in ("application/javascript", "image/svg+xml")
        encoding = ""
        if compressible and len(body) > 1024 and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            body = gzip.compress(body, 6)
            encoding = "gzip"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("ETag", etag)
        if encoding:
            self.send_header("Content-Encoding", encoding)
            self.send_header("Vary", "Accept-Encoding")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status, payload) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def handle_cast(self, path: str) -> None:
        hub = cast_hub_instance()
        remote = self.client_address[0] if self.client_address else ""
        loopback = cast_hub.is_loopback(remote)
        origin = (self.headers.get("Origin") or "").strip()
        if path == "/api/cast/hub":
            if cast_hub.is_upgrade(self.headers):
                # 回环 + Origin 校验（同 serve.py）：本机恶意网页不能冒充本机 UI 拿剪贴板/控制权限。
                loopback_ui = loopback and _local_page_ok(origin)
                hub.serve_ws(self.rfile, self.wfile, self.connection,
                             self.headers, self.client_address, loopback_ui)
                self.close_connection = True
                return
            self.send_json(400, {"error": "需要 WebSocket 升级"})
            return
        if path == "/api/cast/info":
            if loopback and not _local_page_ok(origin):
                self.send_json(403, {"error": "只允许本机页面读取投屏信息"})
                return
            self.send_json(200, hub.info_payload(
                loopback, LAN_MUSIC_PORT, lan_addresses(LAN_MUSIC_PORT)))
            return
        self.send_json(404, {"error": "not found"})


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = os.name != "nt"

    def server_bind(self) -> None:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def start_server(preferred_port: int = 0) -> tuple[ThreadingHTTPServer, str]:
    """优先占用固定端口；被占用时退回随机端口，保证总能启动。"""
    global LOCAL_PAGE_ORIGIN
    ports = [preferred_port] if preferred_port else []
    ports.append(0)
    server = None
    last_error: OSError | None = None
    for port in ports:
        try:
            server = LocalServer(("127.0.0.1", port), Handler)
            break
        except OSError as exc:
            last_error = exc
    if server is None:
        raise last_error or OSError("无法绑定本地端口")
    # 记下本服务自己的页面源：LAN 音乐接口 / 投屏接口据此区分本机 UI 与恶意网页。
    LOCAL_PAGE_ORIGIN = "http://127.0.0.1:%d" % server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, LOCAL_PAGE_ORIGIN + "/"


# ---------------- 原生桥 ----------------

def result(ok: bool = True, **kw) -> str:
    payload = {"ok": ok}
    payload.update(kw)
    return json.dumps(payload, ensure_ascii=False)


class Bridge:
    """网页调用 window.pywebview.api.request(method, argsJson)。"""

    def __init__(self, window_holder: dict):
        self.window_holder = window_holder  # {"window": webview 窗口对象}
        self.saved_path: str = ""

    def request(self, method: str, args_json: str) -> str:
        try:
            args = json.loads(args_json or "{}")
        except ValueError:
            args = {}
        handler = getattr(self, "op_" + method, None)
        if handler is None:
            return result(False, error="未知操作 " + method)
        try:
            return handler(args)
        except Exception as exc:  # noqa: BLE001 桥内任何异常都转成 JSON 错误
            return result(False, error=str(exc) or "操作失败")

    # ---- 基础信息 ----

    def op_info(self, args) -> str:
        # 更新镜像发生在上次进程退出后：更新脚本把耗时写在 update-diag.json，
        # 启动 info 时带回网页（补记进 update.apply）并删除，只消费一次。
        extra = {}
        pending = CONFIG_DIR / "update-diag.json"
        if pending.is_file():
            try:
                data = json.loads(pending.read_text(encoding="utf-8-sig"))
                if isinstance(data, list):
                    extra["diagUpdate"] = [
                        d for d in data
                        if isinstance(d, dict) and d.get("stage") == "mirror"
                        and isinstance(d.get("ms"), (int, float))
                    ]
            except Exception:  # noqa: BLE001 损坏的耗时文件直接丢弃
                pass
            try:
                pending.unlink()
            except OSError:
                pass
        return result(platform="desktop", version=VERSION, app=APP_NAME, **extra)

    def op_diag_set(self, args) -> str:
        set_diag_enabled(bool(args.get("on")))
        return result()

    def op_diag_log(self, args) -> str:
        diag_log_line(args.get("line", ""))
        return result()

    # ---- 文件 ----

    def _window(self):
        return self.window_holder.get("window")

    def op_pick_save_location(self, args) -> str:
        default_name = args.get("defaultName") or "人生日历.md"
        window = self._window()
        if window is None:
            return result(False, error="窗口未就绪")
        # SAVE_DIALOG 的 save_filename 才是默认文件名参数
        paths = window.create_file_dialog(
            _webview().FileDialog.SAVE, save_filename=default_name,
            file_types=("Markdown (*.md;*.markdown)", "所有文件 (*.*)"))
        if not paths:
            return result(canceled=True)
        path = paths if isinstance(paths, str) else paths[0]
        if not path.lower().endswith((".md", ".markdown")):
            path += ".md"
        self.saved_path = path
        self._sync_music_base()
        return result(name=Path(path).name, path=path)

    def op_open_file(self, args) -> str:
        window = self._window()
        if window is None:
            return result(False, error="窗口未就绪")
        paths = window.create_file_dialog(
            _webview().FileDialog.OPEN, allow_multiple=False,
            file_types=("Markdown (*.md;*.markdown;*.txt)", "所有文件 (*.*)"))
        if not paths:
            return result(canceled=True)
        path = paths if isinstance(paths, str) else paths[0]
        try:
            # 读前 stat 预检大小：超大文件不整读进内存再报错。
            if Path(path).stat().st_size > 20 * 1024 * 1024:
                return result(False, error="文件超过 20 MB")
            data = Path(path).read_bytes()
        except OSError as exc:
            return result(False, error="读取失败：" + str(exc))
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            text = data.decode("utf-8", "replace")
        self.saved_path = path
        self._sync_music_base()
        cfg = load_config()
        cfg["file"] = path
        save_config(cfg)
        return result(name=Path(path).name, text=text)

    def op_write_file(self, args) -> str:
        if not self.saved_path:
            return result(False, error="尚未选择保存位置")
        text = args.get("text")
        if not isinstance(text, str):
            return result(False, error="写入内容为空")
        # tmp 名加毫秒后缀（同 serve.py）：固定 .tmp 名并发写会互相踩踏。
        tmp = self.saved_path + ".tmp-%d" % int(time.time() * 1000)
        try:
            with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(text)
            os.replace(tmp, self.saved_path)
        except OSError as exc:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return result(False, error="写入失败：" + str(exc))
        cfg = load_config()
        cfg["file"] = self.saved_path
        save_config(cfg)
        return result()

    def op_read_image(self, args) -> str:
        """按 MD 文件所在目录解析相对路径图片，返回 data URL 给网页显示。"""
        raw = args.get("path")
        if not isinstance(raw, str) or not raw.strip():
            return result(False, error="图片路径为空")
        if raw.startswith(("http://", "https://", "data:")):
            return result(False, error="只支持本地图片路径")
        base = Path(self.saved_path).parent if self.saved_path else Path.cwd()
        normalized = raw.replace("/", os.sep)
        target = Path(normalized)
        if not target.is_absolute():
            target = (base / target).resolve()
            # 相对路径只允许读 MD 同目录及其子目录内的图片，防目录穿越。
            try:
                inside = os.path.commonpath([str(base.resolve()), str(target)]) == str(base.resolve())
            except ValueError:
                inside = False
            if not inside:
                return result(False, error="图片不在日历文件目录内")
        suffix = target.suffix.lower()
        mime = {
            ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
            ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/x-icon",
        }.get(suffix)
        if not mime:
            return result(False, error="不支持的图片类型")
        if not target.is_file():
            return result(False, error="找不到图片文件")
        try:
            # 读前 stat 预检大小：超大图片不整读进内存再报错。
            if target.stat().st_size > 8 * 1024 * 1024:
                return result(False, error="图片超过 8 MB")
            data = target.read_bytes()
        except OSError as exc:
            return result(False, error="读取失败：" + str(exc))
        import base64
        return result(dataUrl="data:%s;base64,%s" % (mime, base64.b64encode(data).decode("ascii")))

    def op_save_asset(self, args) -> str:
        """把图片字节写入 MD 同目录的 <MD文件名>.assets/ 附件目录（内容哈希命名）。"""
        if not self.saved_path:
            return result(False, error="尚未选择保存位置")
        import base64
        import re
        expected_dir = Path(self.saved_path).stem + ".assets"
        dir_name = args.get("dir")
        if (not isinstance(dir_name, str) or dir_name != expected_dir
                or "/" in dir_name or "\\" in dir_name or ".." in dir_name):
            return result(False, error="附件目录名不合法")
        name = args.get("name")
        if not isinstance(name, str) or not re.fullmatch(
                r"[0-9a-f]{16}\.(png|jpg|jpeg|gif|webp|bmp|svg|avif|ico)", name):
            return result(False, error="附件文件名不合法")
        data_url = args.get("dataUrl")
        if not isinstance(data_url, str):
            return result(False, error="图片数据为空")
        m = re.match(r"data:image/[\w.+-]+;base64,", data_url)
        if not m:
            return result(False, error="图片数据格式不正确")
        try:
            data = base64.b64decode(data_url[m.end():], validate=True)
        except ValueError:
            return result(False, error="图片数据不是合法的 base64")
        if len(data) > 8 * 1024 * 1024:
            return result(False, error="图片超过 8 MB")
        target = Path(self.saved_path).parent / dir_name / name
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            # 内容哈希命名天然去重：已存在且字节数相同直接成功。
            if target.is_file() and target.stat().st_size == len(data):
                return result()
        except OSError as exc:
            return result(False, error="写入失败：" + str(exc))
        # tmp 名加毫秒后缀：固定 .tmp 名并发写会互相踩踏。
        tmp = str(target) + ".tmp-%d" % int(time.time() * 1000)
        try:
            with open(tmp, "wb") as fh:
                fh.write(data)
            os.replace(tmp, target)
        except OSError as exc:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return result(False, error="写入失败：" + str(exc))
        return result()

    # ---- 本地媒体库（<MD名>.music/ 音频、<MD名>.ebooks/ 书籍，本体永不进 git） ----

    MEDIA_NAME_PATTERN = (r"[0-9a-f]{16}\.(mp3|m4a|aac|flac|ogg|opus|wav|webm|jpg|png|webp"
                          r"|epub|pdf|mobi|azw3|fb2|cbz|txt|md"
                          r"|mp4|mov|m4v|mkv|srt|vtt|ass|zip)")
    MUSIC_MIME = {
        "mp3": "audio/mpeg", "m4a": "audio/mp4", "aac": "audio/aac", "flac": "audio/flac",
        "ogg": "audio/ogg", "opus": "audio/ogg", "wav": "audio/wav", "webm": "audio/webm",
        "jpg": "image/jpeg", "png": "image/png", "webp": "image/webp",
        "epub": "application/epub+zip", "pdf": "application/pdf",
        "mobi": "application/x-mobipocket-ebook", "azw3": "application/vnd.amazon.ebook",
        "fb2": "application/x-fictionbook+xml", "cbz": "application/vnd.comicbook+zip",
        "txt": "text/plain", "md": "text/markdown",
        # Fushi 沉浸学习：视频 / 字幕 / Yomitan 词典 zip。
        "mp4": "video/mp4", "mov": "video/quicktime", "m4v": "video/x-m4v",
        "mkv": "video/x-matroska",
        "srt": "application/x-subrip", "vtt": "text/vtt", "ass": "text/x-ssa",
        "zip": "application/zip",
    }

    def _music_base(self) -> Path:
        """音乐文件夹的父目录：MD 所在目录；未连接文件时用资源目录。"""
        return Path(self.saved_path).parent if self.saved_path else RESOURCE_DIR

    def _sync_music_base(self) -> None:
        """MD 换位置后，局域网音乐服务也跟着指向新目录。"""
        global MUSIC_BASE_DIR
        MUSIC_BASE_DIR = Path(self.saved_path).parent if self.saved_path else RESOURCE_DIR

    def _music_check(self, args):
        """返回 (目标路径, 错误)。目录为 <MD名>.music / <MD名>.ebooks（书籍可带 ebooks/pictures 分类子目录，旧 files/covers 兼容），文件名必须是 哈希.ext。"""
        import re
        dir_name = args.get("dir")
        stem = Path(self.saved_path).stem if self.saved_path else "人生日历"
        allowed = (stem + ".music", stem + ".ebooks",
                   stem + ".ebooks/ebooks", stem + ".ebooks/pictures",
                   stem + ".ebooks/files", stem + ".ebooks/covers")
        if (not isinstance(dir_name, str) or dir_name not in allowed
                or "\\" in dir_name or ".." in dir_name):
            return None, "音乐目录名不合法"
        name = args.get("name")
        if not isinstance(name, str) or not re.fullmatch(self.MEDIA_NAME_PATTERN, name):
            return None, "音乐文件名不合法"
        return self._music_base() / dir_name / name, ""

    def op_save_music(self, args) -> str:
        """写入音频/封面字节：无体积上限，只受磁盘约束。"""
        import base64
        target, error = self._music_check(args)
        if error:
            return result(False, error=error)
        data_url = args.get("dataUrl")
        if not isinstance(data_url, str) or ";base64," not in data_url:
            return result(False, error="音频数据格式不正确")
        try:
            data = base64.b64decode(data_url.split(";base64,", 1)[1], validate=True)
        except ValueError:
            return result(False, error="音频数据不是合法的 base64")
        if not data:
            return result(False, error="音频数据为空")
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.is_file() and target.stat().st_size == len(data):
                return result()
        except OSError as exc:
            return result(False, error="写入失败：" + str(exc))
        # tmp 名加毫秒后缀：固定 .tmp 名并发写会互相踩踏。
        tmp = str(target) + ".tmp-%d" % int(time.time() * 1000)
        try:
            with open(tmp, "wb") as fh:
                fh.write(data)
            os.replace(tmp, target)
        except OSError as exc:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return result(False, error="写入失败（磁盘空间不足？）：" + str(exc))
        return result()

    def op_read_music(self, args) -> str:
        target, error = self._music_check(args)
        if error:
            return result(False, error=error)
        mime = self.MUSIC_MIME.get(target.suffix.lower().lstrip("."))
        if not mime:
            return result(False, error="不支持的文件类型")
        if not target.is_file():
            return result(False, error="找不到音频文件")
        import base64
        try:
            # 读前 stat 预检：base64 整读会撑爆内存，超过 64MB 如实拒绝。
            if target.stat().st_size > 64 * 1024 * 1024:
                return result(False, error="文件超过 64 MB，请用网页版播放或拆分文件")
            data = target.read_bytes()
        except OSError as exc:
            return result(False, error="读取失败：" + str(exc))
        return result(dataUrl="data:%s;base64,%s" % (mime, base64.b64encode(data).decode("ascii")))

    def op_list_music(self, args) -> str:
        import re
        dir_name = args.get("dir") or ""
        if not isinstance(dir_name, str) or not re.fullmatch(r"[^\\/]{1,80}\.(music|ebooks)", dir_name):
            return result(False, error="音乐目录名不合法")
        folder = self._music_base() / dir_name
        # 按 name 去重合并（同 serve.py）：根平铺与分类子目录同名只记一条。
        files = {}
        if folder.is_dir():
            for entry in sorted(folder.iterdir()):
                if entry.is_file() and re.fullmatch(self.MEDIA_NAME_PATTERN, entry.name):
                    try:
                        files.setdefault(entry.name, {"size": entry.stat().st_size, "sub": ""})
                    except OSError:
                        continue  # 单个文件 stat 失败只跳过该条，不丢整目录
                elif entry.is_dir() and entry.name in ("ebooks", "pictures", "files", "covers"):
                    for sub in sorted(entry.iterdir()):
                        if sub.is_file() and re.fullmatch(self.MEDIA_NAME_PATTERN, sub.name):
                            try:
                                files.setdefault(sub.name, {"size": sub.stat().st_size, "sub": entry.name})
                            except OSError:
                                continue
        return result(files=[{"name": name, "size": info["size"], "sub": info["sub"]}
                             for name, info in sorted(files.items())], path=str(folder))

    def op_delete_music(self, args) -> str:
        import re
        dir_name = args.get("dir") or ""
        names = args.get("names")
        if not isinstance(dir_name, str) or not re.fullmatch(
                r"[^\\/]{1,80}\.music|[^\\/]{1,80}\.ebooks(?:/(?:ebooks|pictures|files|covers))?", dir_name):
            return result(False, error="音乐目录名不合法")
        if not isinstance(names, list) or not names or len(names) > 5000:
            return result(False, error="删除清单不合法")
        removed = 0
        for name in names:
            if not isinstance(name, str) or not re.fullmatch(self.MEDIA_NAME_PATTERN, name):
                continue
            try:
                (self._music_base() / dir_name / name).unlink()
                removed += 1
            except OSError:
                pass
        if args.get("pruneEmpty") and re.search(r"\.ebooks/(?:files|covers)$", dir_name):
            try:
                (self._music_base() / dir_name).rmdir()  # 只删空目录；非空抛 OSError 忽略
            except OSError:
                pass
        return result(removed=removed)

    def op_music_info(self, args) -> str:
        return result(serve=True, key=music_pair_key(), lan=lan_addresses(LAN_MUSIC_PORT),
                      lanPort=LAN_MUSIC_PORT, dir=str(self._music_base()))

    def op_fetch_url(self, args) -> str:
        """原生 HTTP GET（不受网页 CORS 限制）：书源直链下载兜底，只收 http/https。"""
        import base64
        import re
        url = args.get("url")
        if not isinstance(url, str) or not re.fullmatch(r"https?://\S{1,2048}", url):
            return result(False, error="只支持 http/https 直链")
        max_bytes = args.get("maxBytes")
        limit = int(max_bytes) if isinstance(max_bytes, (int, float)) and 0 < max_bytes <= 200 * 1024 * 1024 else 200 * 1024 * 1024
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "LifeCalendar/" + VERSION})
            with urllib.request.urlopen(request, timeout=120) as response:
                data = response.read(limit + 1)
                mime = response.headers.get("Content-Type", "") or ""
                disposition = response.headers.get("Content-Disposition", "") or ""
                final_url = response.geturl()
        except Exception as exc:  # noqa: BLE001 网络失败如实上报
            return result(False, error="下载失败：" + str(exc))
        if len(data) > limit:
            return result(False, error="文件超过 200MB 上限，请手动下载后本地导入")
        name = ""
        match = re.search(r"filename\*?=(?:UTF-8''|\")?([^\";]+)", disposition, re.I)
        if match:
            name = urllib.parse.unquote(match.group(1).strip().rstrip('"'))
        if not name:
            name = urllib.parse.unquote(final_url.split("?")[0].rstrip("/").rsplit("/", 1)[-1])
        return result(dataUrl="data:application/octet-stream;base64," + base64.b64encode(data).decode("ascii"),
                      name=name, mime=mime)

    def _release_url(self, relative_or_url: str) -> str:
        if relative_or_url.startswith("http"):
            return urllib.parse.quote(relative_or_url, safe=":/?#[]@!$&'()*+,;=%")
        base = "https://pass-you.github.io/life/release/"
        return base + urllib.parse.quote(relative_or_url.rsplit("/", 1)[-1])

    def op_restore_saved_file(self, args) -> str:
        path = self.saved_path or load_config().get("file") or ""
        if not path or not Path(path).is_file():
            return result(none=True)
        try:
            # 读前 stat 预检大小：超大文件不整读进内存再丢弃。
            if Path(path).stat().st_size > 20 * 1024 * 1024:
                return result(none=True)
            data = Path(path).read_bytes()
        except OSError:
            return result(none=True)
        self.saved_path = path
        self._sync_music_base()
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            text = data.decode("utf-8", "replace")
        return result(name=Path(path).name, text=text)

    def op_clear_saved_file(self, args) -> str:
        self.saved_path = ""
        cfg = load_config()
        cfg.pop("file", None)
        save_config(cfg)
        return result()

    # ---- 更新 ----

    def _fetch_version_manifest(self) -> dict | None:
        # 版本号发布后 GitHub Pages 会缓存约 10 分钟；时间戳参数确保每次检查拿到最新清单。
        url = VERSION_URL + ("&" if "?" in VERSION_URL else "?") + "t=%d" % int(time.time())
        request = urllib.request.Request(
            url, headers={"User-Agent": "LifeCalendar/" + VERSION})
        with urllib.request.urlopen(request, timeout=10) as response:
            data = response.read()
        return json.loads(data.decode("utf-8"))

    def op_check_update(self, args) -> str:
        try:
            manifest = self._fetch_version_manifest()
        except Exception as exc:  # noqa: BLE001 网络问题不算软件错误
            return result(False, error="检查更新失败：" + str(exc))
        latest = str(manifest.get("version", "0"))
        has_update = compare_version(latest, VERSION) > 0
        win = manifest.get("windows") or {}
        delta = win.get("delta") or {}
        size = win.get("size", 0)
        if delta.get("url") and str(delta.get("base")) == VERSION:
            size = delta.get("size", size)  # 提示里显示实际要下载的增量包大小
        return result(hasUpdate=has_update, current=VERSION, latest=latest,
                      notes=manifest.get("notes", ""), size=size)

    def op_apply_update(self, args) -> str:
        try:
            return self._apply_update()
        except Exception as exc:  # noqa: BLE001
            return result(False, error="更新失败：" + str(exc))

    def _apply_update(self) -> str:
        # 诊断打点 #10：下载 / 校验 / 交接各阶段耗时（脱敏枚举，随结果带回网页）。
        diag_on = diag_enabled()
        diag = []

        def stage_ms(t0: float) -> int:
            return int((time.perf_counter() - t0) * 1000)

        t0 = time.perf_counter()
        manifest = self._fetch_version_manifest()
        if diag_on:
            diag.append({"stage": "manifest", "ms": stage_ms(t0)})
        win = manifest.get("windows") or {}
        url = win.get("url")
        if not url:
            raise RuntimeError("版本清单缺少 Windows 安装包地址")
        latest = str(manifest.get("version") or "?")

        current_exe = Path(sys.executable).resolve()
        install_dir = current_exe.parent
        work_root = Path(tempfile.gettempdir()) / "LifeCalendar-update"
        shutil.rmtree(work_root, ignore_errors=True)
        work_root.mkdir(parents=True, exist_ok=True)
        cache_dir = CONFIG_DIR / "update-cache"
        cache_dir.mkdir(parents=True, exist_ok=True)

        log_line("开始更新：%s -> %s，安装目录 %s" % (VERSION, latest, install_dir))

        # 单级增量：本地版本 == 基底版本才尝试；基底哈希不符 / 下载校验失败一律回退全量，
        # 永不产生半新半旧状态。
        delta = win.get("delta") or {}
        new_app = None
        via_delta = False
        if delta.get("url") and str(delta.get("base")) == VERSION:
            try:
                new_app = self._stage_delta(delta, install_dir, current_exe.name, work_root, cache_dir,
                                            diag=diag if diag_on else None)
                via_delta = True
            except Exception as exc:  # noqa: BLE001 增量不可用不算错误，回退全量
                log_line("增量更新回退全量：%s" % exc)
                shutil.rmtree(work_root / "new", ignore_errors=True)
        if new_app is None:
            zip_path = cache_dir / "update.zip"
            t0 = time.perf_counter()
            try:
                download(self._release_url(url), zip_path, win.get("sha256", ""),
                         expected_size=int(win.get("size") or 0))
            except Exception:
                shutil.rmtree(work_root, ignore_errors=True)
                raise
            if diag_on:
                diag.append({"stage": "download", "ms": stage_ms(t0), "channel": "full"})
            # 解压到系统临时目录：安装目录旁永远不产生暂存 / 备份 / 嵌套文件夹。
            new_root = work_root / "new"
            t0 = time.perf_counter()
            try:
                with zipfile.ZipFile(zip_path, "r") as zf:
                    zf.extractall(new_root)
                # 兼容两种安装包结构：根级直铺与「人生日历/」包装包（旧版更新器兼容）。
                new_app = locate_new_app(new_root, current_exe.name)
            except Exception:
                shutil.rmtree(work_root, ignore_errors=True)
                raise
            if diag_on:
                diag.append({"stage": "verify", "ms": stage_ms(t0), "channel": "full"})

        # 下载缓存只留本次要用的包；旧版本包与中断的 .partial 一并清掉。
        keep_name = "delta.zip" if via_delta else "update.zip"
        for p in cache_dir.iterdir():
            if p.is_file() and p.name != keep_name:
                try:
                    p.unlink()
                except OSError:
                    pass

        t0 = time.perf_counter()
        script = _updater_script(
            os.getpid(), install_dir, hoist_target(install_dir), new_app,
            current_exe.name, work_root, CONFIG_DIR / "desktop.log")
        run_updater_script(script, work_root)
        if diag_on:
            diag.append({"stage": "handoff", "ms": stage_ms(t0)})

        # 给前端留出显示「正在更新」的时间，随后退出，由更新脚本等待本进程结束后替换文件。
        threading.Timer(1.2, quit_app, args=(self.window_holder,)).start()
        return result(message="正在更新到 " + latest +
                      ("（增量包校验通过）" if via_delta else "（安装包校验通过）") +
                      "，即将自动重启",
                      version=latest, diag=diag)

    def _stage_delta(self, delta: dict, install_dir: Path, exe_name: str,
                     work_root: Path, cache_dir: Path, diag: list | None = None) -> Path:
        """下载增量包并在临时目录拼出完整新版本；任何不符抛异常，由调用方回退全量。

        本地基底逐文件核对 sha256：缺失或被改动的文件（含用户误删）都回退全量。
        未变文件从安装目录复制，变更文件从增量包解压并校验，删除清单里的文件不进拼装目录，
        由镜像脚本的 /MIR 清掉。用户笔记与媒体库不参与拼装（镜像脚本 /XF /XD 保护）。
        """
        zip_path = cache_dir / "delta.zip"
        t0 = time.perf_counter()
        download(self._release_url(delta["url"]), zip_path, delta.get("sha256", ""),
                 expected_size=int(delta.get("size") or 0))
        if diag is not None:
            diag.append({"stage": "download", "ms": int((time.perf_counter() - t0) * 1000), "channel": "delta"})
            t0 = time.perf_counter()
        with zipfile.ZipFile(zip_path) as zf:
            meta = json.loads(zf.read("delta.json").decode("utf-8"))
            if str(meta.get("base")) != VERSION:
                raise RuntimeError("增量包基底版本不符")
            base_files = meta.get("baseFiles") or {}
            changed = meta.get("files") or {}
            deleted = set(meta.get("deleted") or [])
            if not base_files:
                raise RuntimeError("增量包缺少基底清单")
            staging = work_root / "new" / APP_NAME

            def safe_rel(name: str) -> Path:
                rel = Path(name)
                if rel.is_absolute() or ".." in rel.parts:
                    raise RuntimeError("增量包路径非法：" + name)
                return rel

            for name, want in base_files.items():
                rel = safe_rel(name)
                src = install_dir / rel
                if file_sha256(src) != want:
                    raise RuntimeError("本地文件与基底不符：" + name)
                if name not in changed and name not in deleted:
                    dst = staging / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
            for name, want in changed.items():
                rel = safe_rel(name)
                data = zf.read("人生日历/" + name)
                if hashlib.sha256(data).hexdigest() != want:
                    raise RuntimeError("增量文件校验失败：" + name)
                dst = staging / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(data)
        if not (staging / exe_name).is_file():
            raise RuntimeError("增量拼装结果缺少 " + exe_name)
        if diag is not None:
            diag.append({"stage": "verify", "ms": int((time.perf_counter() - t0) * 1000), "channel": "delta"})
        return staging


def locate_new_app(new_root: Path, exe_name: str) -> Path:
    """在解压目录里定位应用内容层。

    兼容两种安装包结构：根级直铺（exe 就在解压根，解压向导建一层文件夹直接项目文件）
    与「人生日历/」包装包（旧版一键更新器只认这个结构，保持更新链路兼容）。
    """
    if (new_root / exe_name).is_file():
        return new_root
    named = new_root / APP_NAME
    if (named / exe_name).is_file():
        return named
    for p in new_root.iterdir():
        if p.is_dir() and (p / exe_name).is_file():
            return p
    raise RuntimeError("安装包内容不完整：找不到 " + exe_name)


def hoist_target(install_dir: Path) -> Path:
    """更新落点：正处在旧版残留（嵌套 / 暂存 / 备份）目录里时，回到外层主文件夹。

    旧版更新器会留下 `.life-update-*` 暂存目录、`<名>.old*` 备份目录，
    或把新版本挪进旧目录形成 `人生日历/人生日历` 嵌套；Windows 解压向导
    还会形成 `LifeCalendar-*/人生日历` 套娃。更新时统一归位，
    保证安装位置最终只剩一个主文件夹。
    """
    name = install_dir.name
    dot_old = name.find(".old")
    if dot_old > 0 and (name[dot_old:] == ".old" or name[dot_old:].startswith(".old-")):
        name = name[:dot_old]
        target = install_dir.parent / name
    else:
        target = install_dir
    while True:
        parent = target.parent
        if parent == target:
            break
        if (parent.name.lower() == target.name.lower()
                or parent.name.startswith(".life-update")
                or parent.name.startswith(name + ".old")):
            target = parent.parent / name
            continue
        # 解压向导套娃：外层是 LifeCalendar-* 包装目录、内层是「人生日历」，归位到外层。
        if target.name == APP_NAME and parent.name.lower().startswith(APP_ID.lower()):
            target = parent
            continue
        break
    return target


def run_updater_script(script: str, work_root: Path) -> None:
    """把替换脚本交给独立 PowerShell 进程执行（UTF-8 BOM 写盘，中文路径无编码问题）。"""
    # 启动归一 / 套娃归位路径不经过 _apply_update，临时目录可能不存在（或被启动清理删掉）。
    work_root.mkdir(parents=True, exist_ok=True)
    script_path = work_root / ("update-%d.ps1" % os.getpid())
    script_path.write_text(script, encoding="utf-8-sig")
    creationflags = 0
    if os.name == "nt":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    subprocess.Popen(
        ["powershell.exe", "-NoProfile", "-NonInteractive",
         "-ExecutionPolicy", "Bypass", "-File", str(script_path)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        close_fds=True, creationflags=creationflags)


def normalized_install_dir(install_dir: Path) -> Path | None:
    """主文件夹归一目标：旧版解压向导命名（LifeCalendar-*）改为「人生日历」，否则 None。

    主文件夹名不带版本号，不随版本过时；用户自定义目录名不擅自动，
    同级已有「人生日历」时不覆盖、保留原名。
    """
    name = install_dir.name
    if not name.lower().startswith(APP_ID.lower()):
        return None
    target = install_dir.parent / APP_NAME
    if target == install_dir or target.exists():
        return None
    return target


FIXUP_COOLDOWN_SECONDS = 7 * 24 * 3600


def fixup_on_cooldown() -> bool:
    """自动归一/归位冷却期：一次尝试后 7 天内不再自动重试。

    归一/归位靠「本进程退出 → 外部脚本 → 重启」完成；脚本失败后若重启再无条件
    重试，会形成无限重启循环（表现为点 exe 后几分钟起不来）。进入冷却期加上
    重启命令携带 --skip-fixup，双保险断环。
    """
    try:
        return time.time() < float(load_config().get("fixupCooldownUntil", 0))
    except (TypeError, ValueError):
        return False


def mark_fixup_attempt() -> None:
    cfg = load_config()
    cfg["fixupCooldownUntil"] = time.time() + FIXUP_COOLDOWN_SECONDS
    save_config(cfg)


def maybe_normalize_name() -> None:
    """启动时把旧版命名（LifeCalendar-*）的主文件夹归一改名。

    只在存量安装上触发一次，改名后目录名固定为「人生日历」；
    目录被占用 / 无权限时脚本内静默保留原名，不影响启动。
    """
    if not getattr(sys, "frozen", False):
        return
    exe_path = Path(sys.executable).resolve()
    install_dir = exe_path.parent
    target = normalized_install_dir(install_dir)
    if target is None:
        return
    if fixup_on_cooldown():
        return
    mark_fixup_attempt()
    work_root = Path(tempfile.gettempdir()) / "LifeCalendar-update"
    script = _rename_script(
        os.getpid(), install_dir, target, exe_path.name, CONFIG_DIR / "desktop.log")
    try:
        run_updater_script(script, work_root)
    except Exception as exc:  # noqa: BLE001 归一失败不拦启动
        log_line("主文件夹归一改名脚本启动失败（%r），保留原名继续启动" % (exc,))
        return
    log_line("主文件夹归一改名：%s -> %s" % (install_dir, target))
    os._exit(0)


def _rename_script(pid: int, old_dir: Path, new_dir: Path, exe_name: str,
                   log_path: Path) -> str:
    """生成改名脚本：主文件夹归一改名后从新路径重启（UTF-8 BOM 写盘）。"""
    def q(value) -> str:
        return "'" + str(value).replace("'", "''") + "'"

    template = r"""
$ErrorActionPreference = 'SilentlyContinue'
$OldPid = @PID@
$Old = @OLD@
$New = @NEW@
$ExeName = @EXE@
$Log = @LOG@

function Log([string]$Message) {
    try { Add-Content -LiteralPath $Log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' [rename] ' + $Message) -Encoding UTF8 } catch {}
}

Log ('rename start, waiting pid ' + $OldPid)
try {
    $proc = Get-Process -Id $OldPid -ErrorAction SilentlyContinue
    if ($proc) { $proc.WaitForExit(60000) | Out-Null }
} catch {}
Start-Sleep -Milliseconds 800
try { Set-Location -LiteralPath $env:TEMP } catch {}

$Launch = $Old
if (-not (Test-Path -LiteralPath $New)) {
    # 目录可能被资源管理器/杀毒短暂占用，重试几轮而不是立刻放弃
    for ($i = 0; $i -lt 5; $i++) {
        try {
            Rename-Item -LiteralPath $Old -NewName (Split-Path -Leaf $New) -ErrorAction Stop
            $Launch = $New
            Log ('main folder renamed to ' + $Launch)
            break
        } catch {
            Start-Sleep -Milliseconds 600
        }
    }
    if ($Launch -eq $Old) { Log 'rename failed, keeping current name' }
} else {
    Log 'canonical name already taken, keeping current name'
}

if (Test-Path -LiteralPath (Join-Path $Launch $ExeName)) {
    # --skip-fixup：重启后不再触发改名/归位，失败时不会无限重启循环
    Start-Process -FilePath (Join-Path $Launch $ExeName) -ArgumentList '--skip-fixup' -WorkingDirectory $Launch
} else {
    Log 'restart failed: exe missing after rename'
}
"""
    for token, value in (
        ("@PID@", pid),
        ("@OLD@", q(old_dir)),
        ("@NEW@", q(new_dir)),
        ("@EXE@", q(exe_name)),
        ("@LOG@", q(log_path)),
    ):
        template = template.replace(token, str(value))
    return template


def maybe_relayout() -> None:
    """两层套娃安装（LifeCalendar-*/人生日历/）启动时自动归位。

    旧版更新器把新版本放进「人生日历」内层，外层是解压向导建的 LifeCalendar-* 文件夹；
    新版启动时把项目文件提升到外层、删掉内层，再从外层启动，保证更新后也只有一个主文件夹。
    """
    if not getattr(sys, "frozen", False):
        return
    exe_path = Path(sys.executable).resolve()
    inner = exe_path.parent
    if inner.name != APP_NAME:
        return
    outer = inner.parent
    if outer == inner or outer.parent == outer:  # 盘根不归位
        return
    if not (outer.name.lower().startswith(APP_ID.lower()) or outer.name == APP_NAME):
        return
    if (outer / exe_path.name).is_file():  # 外层已是主文件夹
        return
    if fixup_on_cooldown():
        return
    mark_fixup_attempt()
    work_root = Path(tempfile.gettempdir()) / "LifeCalendar-update"
    script = _relayout_script(
        os.getpid(), inner, outer, exe_path.name, CONFIG_DIR / "desktop.log")
    try:
        run_updater_script(script, work_root)
    except Exception as exc:  # noqa: BLE001 归位失败不拦启动
        log_line("套娃归位脚本启动失败（%r），保留现状继续启动" % (exc,))
        return
    log_line("安装目录套娃（%s），归位到 %s" % (inner, outer))
    os._exit(0)


def _relayout_script(pid: int, inner: Path, outer: Path, exe_name: str,
                     log_path: Path) -> str:
    """生成归位脚本：把内层项目文件提升到外层主文件夹后重启（UTF-8 BOM 写盘）。"""
    def q(value) -> str:
        return "'" + str(value).replace("'", "''") + "'"

    template = r"""
$ErrorActionPreference = 'SilentlyContinue'
$OldPid = @PID@
$Inner = @INNER@
$Outer = @OUTER@
$ExeName = @EXE@
$Log = @LOG@

function Log([string]$Message) {
    try { Add-Content -LiteralPath $Log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' [relayout] ' + $Message) -Encoding UTF8 } catch {}
}

function Remove-Dir([string]$Path) {
    if (-not $Path) { return }
    for ($i = 0; $i -lt 8; $i++) {
        if (-not (Test-Path -LiteralPath $Path)) { return }
        Remove-Item -LiteralPath $Path -Recurse -Force
        if (-not (Test-Path -LiteralPath $Path)) { return }
        Start-Sleep -Milliseconds 400
    }
}

Log ('relayout start, waiting pid ' + $OldPid)
try {
    $proc = Get-Process -Id $OldPid -ErrorAction SilentlyContinue
    if ($proc) { $proc.WaitForExit(60000) | Out-Null }
} catch {}
Start-Sleep -Milliseconds 800
try { Set-Location -LiteralPath $env:TEMP } catch {}

New-Item -ItemType Directory -Force -Path $Outer | Out-Null

# 内层条目全部提升到外层。同名冲突时：用户笔记（*.md / *.markdown）两边都保留，
# 内层这份改名搬出绝不覆盖；其余条目以外层新版本为准。
foreach ($item in @(Get-ChildItem -LiteralPath $Inner -Force)) {
    $dest = Join-Path $Outer $item.Name
    try {
        if (Test-Path -LiteralPath $dest) {
            if ($item.Name -like '*.md' -or $item.Name -like '*.markdown') {
                # 「归位前-x.md」已存在时加序号：绝不覆盖上一次归位保留的笔记。
                $dest = Join-Path $Outer ('归位前-' + $item.Name)
                $seq = 2
                while (Test-Path -LiteralPath $dest) {
                    $dest = Join-Path $Outer ('归位前' + $seq + '-' + $item.Name)
                    $seq++
                }
            } else {
                Remove-Item -LiteralPath $dest -Recurse -Force
            }
        }
        Move-Item -LiteralPath $item.FullName -Destination $dest -Force
    } catch {
        Log ('move failed: ' + $item.FullName)
    }
}

# exe 已提升且内层不再有 exe 才删内层，从外层启动。
$ok = $false
if ((Test-Path -LiteralPath (Join-Path $Outer $ExeName)) -and
    -not (Test-Path -LiteralPath (Join-Path $Inner $ExeName))) {
    Remove-Dir $Inner
    $ok = -not (Test-Path -LiteralPath $Inner)
}

if ($ok) {
    # 主文件夹归一改名：旧版解压向导命名（LifeCalendar-*）改为不带版本号的「人生日历」。
    $Launch = $Outer
    if (@NEEDRENAME@) {
        $canonical = Join-Path (Split-Path -Parent $Outer) @CANON@
        if (-not (Test-Path -LiteralPath $canonical)) {
            try {
                Rename-Item -LiteralPath $Outer -NewName @CANON@ -ErrorAction Stop
                $Launch = $canonical
                Log ('main folder renamed to ' + $Launch)
            } catch {
                Log 'rename main folder failed, keeping current name'
            }
        }
    }
    Log 'relayout done, restarting from outer folder'
    Start-Process -FilePath (Join-Path $Launch $ExeName) -ArgumentList '--skip-fixup' -WorkingDirectory $Launch
} else {
    Log 'relayout fallback: restart from inner folder'
    Start-Process -FilePath (Join-Path $Inner $ExeName) -ArgumentList '--skip-fixup' -WorkingDirectory $Inner
}
"""
    need_rename = (outer.name.lower().startswith(APP_ID.lower())
                   and outer.name != APP_NAME)
    for token, value in (
        ("@PID@", pid),
        ("@INNER@", q(inner)),
        ("@OUTER@", q(outer)),
        ("@EXE@", q(exe_name)),
        ("@CANON@", q(APP_NAME)),
        ("@NEEDRENAME@", "$true" if need_rename else "$false"),
        ("@LOG@", q(log_path)),
    ):
        template = template.replace(token, str(value))
    return template


def _updater_script(pid: int, install_dir: Path, target_dir: Path, new_dir: Path,
                    exe_name: str, work_root: Path, log_path: Path) -> str:
    """生成替换脚本（写成 UTF-8 BOM 文件由 PowerShell 执行，中文路径无编码问题）。

    更新只维护安装目录这一个主文件夹：新版本在系统临时目录解压校验后，
    原地镜像进主文件夹（覆盖旧文件、清掉新版本不再包含的旧文件），
    不在安装目录旁产生暂存 / 备份 / 嵌套文件夹。
    """
    def q(value) -> str:
        return "'" + str(value).replace("'", "''") + "'"

    template = r"""
$ErrorActionPreference = 'SilentlyContinue'
$OldPid = @PID@
$Install = @INSTALL@
$Target = @TARGET@
$NewDir = @NEW@
$ExeName = @EXE@
$Work = @WORK@
$Log = @LOG@
$DiagOn = @DIAGON@
$DiagFile = @DIAGFILE@

function Log([string]$Message) {
    try { Add-Content -LiteralPath $Log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' [update] ' + $Message) -Encoding UTF8 } catch {}
}

function Remove-Dir([string]$Path) {
    if (-not $Path) { return }
    for ($i = 0; $i -lt 8; $i++) {
        if (-not (Test-Path -LiteralPath $Path)) { return }
        Remove-Item -LiteralPath $Path -Recurse -Force
        if (-not (Test-Path -LiteralPath $Path)) { return }
        Start-Sleep -Milliseconds 400
    }
}

# 用户笔记 / 写盘中间文件（*.md、*.crswap、*.tmp）：删目录前并入主文件夹，绝不丢数据。
function Protect-UserFiles([string]$From, [string]$To) {
    if (-not $From -or -not $To -or -not (Test-Path -LiteralPath $From)) { return }
    foreach ($f in @(Get-ChildItem -LiteralPath $From -File -Force)) {
        $n = $f.Name
        if ($n -notlike '*.md' -and $n -notlike '*.markdown' -and $n -notlike '*.crswap' -and $n -notlike '*.tmp') { continue }
        $dest = Join-Path $To $n
        if (Test-Path -LiteralPath $dest) { continue }
        Move-Item -LiteralPath $f.FullName -Destination $dest -Force
    }
}

Log ('updater start, waiting pid ' + $OldPid)
try {
    $proc = Get-Process -Id $OldPid -ErrorAction SilentlyContinue
    if ($proc) { $proc.WaitForExit(60000) | Out-Null }
} catch {}
Start-Sleep -Milliseconds 800
try { Set-Location -LiteralPath $env:TEMP } catch {}

# 主文件夹就位：只维护这一个文件夹，不新建、不改名任何同级目录。
New-Item -ItemType Directory -Force -Path $Target | Out-Null

# 旧运行目录里的用户笔记先并入主文件夹，镜像 / 清理都不会丢。
if ($Install -ne $Target) { Protect-UserFiles $Install $Target }

$MirrorWatch = [System.Diagnostics.Stopwatch]::StartNew()
# 替换前备份：将被覆盖 / 删除的旧文件先移入临时备份（用户笔记与媒体库除外），
# 镜像失败时原样移回，绝不留下半新半旧的混合目录。
$Backup = Join-Path $Work 'backup'
New-Item -ItemType Directory -Force -Path $Backup | Out-Null
& robocopy.exe $Target $Backup /E /MOV /XF *.md *.markdown *.crswap *.tmp /XD *.assets *.music *.ebooks /R:1 /W:1 /NFL /NDL /NJH /NJS | Out-Null

# 原地镜像新版本：覆盖旧文件、补齐新文件、清掉新版本不再包含的旧文件。
# *.md / *.markdown / *.crswap / *.tmp 除外；用户媒体库目录（*.assets / *.music / *.ebooks）
# 用 /XD 免拷免删，/MIR 不会清掉安装目录里的附件与音频书籍；旧进程句柄偶发未释放，最多重试 4 轮。
$mirrorOk = $false
for ($i = 0; $i -lt 4; $i++) {
    & robocopy.exe $NewDir $Target /MIR /XF *.md *.markdown *.crswap *.tmp /XD *.assets *.music *.ebooks /R:2 /W:1 /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -lt 8) { $mirrorOk = $true; break }
    Start-Sleep -Seconds 2
}

$ok = $false
if ($mirrorOk -and (Test-Path -LiteralPath (Join-Path $Target $ExeName))) { $ok = $true }
# 诊断打点 #10（镜像阶段）：本进程退出后才执行，耗时写 update-diag.json，
# 新版启动 info 时带回网页补记进 update.apply。
$MirrorWatch.Stop()
if ($DiagOn) {
    try { Set-Content -LiteralPath $DiagFile -Value ('[{"stage":"mirror","ms":' + [int]$MirrorWatch.ElapsedMilliseconds + '}]') -Encoding UTF8 } catch {}
}

if ($ok) {
    # 清理旧版残留：旧运行目录（嵌套 / 暂存目录）及其外层残留文件夹。
    if ($Install -ne $Target) {
        Remove-Dir $Install
        $leftover = Split-Path -Parent $Install
        if ($leftover -and $leftover -ne $Target) {
            $leaf = Split-Path -Leaf $leftover
            if ($leaf -like '.life-update*' -or $leaf -like (@BASE@ + '.old*')) {
                Remove-Dir $leftover
            }
        }
    }
    # 同级残留（.life-update*、<名>.old*）一并清掉，只留主文件夹。
    $appLeaf = Split-Path -Leaf $Target
    $parentOfTarget = Split-Path -Parent $Target
    if ($parentOfTarget) {
        foreach ($item in (Get-ChildItem -LiteralPath $parentOfTarget -Force)) {
            if ($item.FullName -eq $Target) { continue }
            $staleName = $item.Name
            if ($staleName -like '.life-update*' -or $staleName -like ($appLeaf + '.old*') -or $staleName -like (@BASE@ + '.old*')) {
                Remove-Dir $item.FullName
            }
        }
    }
}

# 主文件夹归一改名：旧版解压向导命名（LifeCalendar-*）改为不带版本号的「人生日历」，
# 名字不再随版本过时；同级已有「人生日历」或改名失败时静默保留原名。
$Launch = $Target
if ($ok -and @NEEDRENAME@) {
    $canonical = Join-Path (Split-Path -Parent $Target) @CANON@
    if (-not (Test-Path -LiteralPath $canonical)) {
        try {
            Rename-Item -LiteralPath $Target -NewName @CANON@ -ErrorAction Stop
            $Launch = $canonical
            Log ('main folder renamed to ' + $Launch)
        } catch {
            Log 'rename main folder failed, keeping current name'
        }
    } else {
        Log 'canonical name already taken, keeping current name'
    }
}

if ($ok) {
    Log 'new version in place, restarting'
    Start-Process -FilePath (Join-Path $Launch $ExeName) -ArgumentList '--skip-fixup' -WorkingDirectory $Launch
} else {
    Log 'update failed: mirror incomplete'
    # 回滚：备份原样移回（/MIR 清掉本次镜像写入的新文件），恢复旧版完整目录。
    $hasBackup = @(Get-ChildItem -LiteralPath $Backup -Recurse -File -Force -ErrorAction SilentlyContinue).Count -gt 0
    if ($hasBackup) {
        for ($i = 0; $i -lt 3; $i++) {
            & robocopy.exe $Backup $Target /MIR /XF *.md *.markdown *.crswap *.tmp /XD *.assets *.music *.ebooks /R:2 /W:1 /NFL /NDL /NJH /NJS | Out-Null
            if ($LASTEXITCODE -lt 8) { break }
            Start-Sleep -Seconds 2
        }
        Log 'rolled back to previous version'
    }
    if (Test-Path -LiteralPath (Join-Path $Target $ExeName)) {
        Log 'restarting previous version'
        Start-Process -FilePath (Join-Path $Target $ExeName) -ArgumentList '--skip-fixup' -WorkingDirectory $Target
    } elseif ($Install -ne $Target -and (Test-Path -LiteralPath (Join-Path $Install $ExeName))) {
        Start-Process -FilePath (Join-Path $Install $ExeName) -ArgumentList '--skip-fixup' -WorkingDirectory $Install
    } else {
        Log 'update failed: exe missing after rollback'
    }
}

Remove-Dir $Work
Log ('updater done, ok=' + $ok)
"""
    need_rename = (target_dir.name.lower().startswith(APP_ID.lower())
                   and target_dir.name != APP_NAME)
    for token, value in (
        ("@PID@", pid),
        ("@INSTALL@", q(install_dir)),
        ("@TARGET@", q(target_dir)),
        ("@NEW@", q(new_dir)),
        ("@EXE@", q(exe_name)),
        ("@BASE@", q(install_dir.name)),
        ("@CANON@", q(APP_NAME)),
        ("@NEEDRENAME@", "$true" if need_rename else "$false"),
        ("@WORK@", q(work_root)),
        ("@LOG@", q(log_path)),
        ("@DIAGON@", "$true" if diag_enabled() else "$false"),
        ("@DIAGFILE@", q(log_path.parent / "update-diag.json")),
    ):
        template = template.replace(token, str(value))
    return template


def compare_version(a: str, b: str) -> int:
    def parts(v: str):
        return [int(x) for x in re_split(v)]
    pa, pb = parts(a), parts(b)
    for i in range(max(len(pa), len(pb))):
        x = pa[i] if i < len(pa) else 0
        y = pb[i] if i < len(pb) else 0
        if x != y:
            return 1 if x > y else -1
    return 0


def re_split(v: str):
    out = []
    num = ""
    for ch in v:
        if ch.isdigit():
            num += ch
        else:
            if num:
                out.append(num)
                num = ""
    if num:
        out.append(num)
    return out or ["0"]


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                digest.update(chunk)
    except OSError:
        return ""
    return digest.hexdigest()


def download(url: str, target: Path, expected_sha256: str, expected_size: int = 0) -> str:
    """流式下载到 .partial，大小 + sha256 校验通过才转正；已存在且校验通过的包直接复用。"""
    if target.is_file():
        digest = file_sha256(target)
        if digest and (not expected_size or target.stat().st_size == expected_size) \
                and (not expected_sha256 or digest == expected_sha256.lower()):
            return digest
    partial = target.with_name(target.name + ".partial")
    request = urllib.request.Request(url, headers={"User-Agent": "LifeCalendar/" + VERSION})
    digest = hashlib.sha256()
    size = 0
    try:
        with urllib.request.urlopen(request, timeout=180) as response, open(partial, "wb") as fh:
            while True:
                chunk = response.read(1 << 20)
                if not chunk:
                    break
                fh.write(chunk)
                digest.update(chunk)
                size += len(chunk)
        if expected_size and size != expected_size:
            raise RuntimeError("安装包大小校验失败")
        if expected_sha256 and digest.hexdigest() != expected_sha256.lower():
            raise RuntimeError("安装包校验失败")
    except BaseException:
        try:
            partial.unlink()
        except OSError:
            pass
        raise
    partial.replace(target)
    return digest.hexdigest()


def quit_app(window_holder: dict) -> None:
    # 更新流程里必须保证进程真的退出：窗口销毁偶发阻塞时用 2 秒看门狗兜底。
    threading.Timer(2.0, lambda: os._exit(0)).start()
    window = window_holder.get("window")
    if window is not None:
        try:
            window.destroy()
        except Exception:
            pass
    os._exit(0)


def cleanup_update_leftovers() -> None:
    """清理更新残留：临时下载目录、解压暂存目录、旧版本备份目录。

    只删除 10 分钟以前创建的目录，避免误伤正在进行中的更新。
    """
    temp = Path(tempfile.gettempdir())
    targets = [temp / "LifeCalendar-update"]
    targets += list(temp.glob("LifeCalendar-update-*"))
    if getattr(sys, "frozen", False):
        install_dir = Path(sys.executable).resolve().parent
        parent = install_dir.parent
        # 固定目录名（当前方案）+ 带后缀的旧命名（清理历史版本残留）
        targets += [parent / ".life-update", parent / (install_dir.name + ".old")]
        targets += list(parent.glob(".life-update-*"))
        targets += list(parent.glob(install_dir.name + ".old-*"))
        # 主文件夹归一改名前的旧命名（LifeCalendar-*）残留一并清理
        targets += list(parent.glob(APP_ID + "*.old*"))
    now = time.time()
    stale = []
    for p in targets:
        try:
            if now - p.stat().st_mtime > 600:
                stale.append(str(p))
        except OSError:
            continue
    if stale:
        cleanup_files(stale)


def cleanup_files(paths: list[str]) -> None:
    """新进程启动时删除更新残留；旧进程可能还没退出，重试若干次。"""
    for raw in paths:
        p = Path(raw)
        for _ in range(40):
            try:
                if p.exists() and p.is_dir():
                    shutil.rmtree(p, ignore_errors=True)
                elif p.exists():
                    p.unlink()
                break
            except OSError:
                time.sleep(0.25)


def netfx_release() -> int:
    """读取 .NET Framework 4.x 的 Release 号；没有则返回 0。"""
    if os.name != "nt":
        return 0
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full",
        ) as key:
            release, _ = winreg.QueryValueEx(key, "Release")
        return int(release)
    except Exception:  # noqa: BLE001 没有该键就是没装
        return 0


def log_line(text: str) -> None:
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        with open(CONFIG_DIR / "desktop.log", "a", encoding="utf-8") as fh:
            fh.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), text))
    except OSError:
        pass


def show_message(title: str, text: str, error: bool = True) -> None:
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, text, title, 0x10 if error else 0x40)
    except Exception:  # noqa: BLE001
        sys.stderr.write(text + "\n")


WEB_URL = "https://pass-you.github.io/life/"


def strip_motw() -> None:
    """删除安装目录里的 Mark-of-the-Web 标记。

    从浏览器下载 zip 再解压时，Windows 会给每个文件写 Zone.Identifier，
    .NET Framework 随后拒绝 Assembly.LoadFrom 这些程序集（pythonnet/WebView2），
    导致「Failed to resolve Python.Runtime.Loader.Initialize」。目录不可写时静默跳过，
    由随包的 exe.config（loadFromRemoteSources）兜底。
    """
    if not getattr(sys, "frozen", False):
        return
    # 只在首次启动或版本/目录变化时扫描：MOTW 来自下载解压，清过一次就不会再出现，
    # 每次启动全量 walk + DeleteFileW 在杀毒实时扫描下会拖慢启动数秒。
    cfg = load_config()
    motw_key = "%s|%s" % (RESOURCE_DIR, VERSION)
    if cfg.get("motwCleared") == motw_key:
        return
    try:
        import ctypes

        delete = ctypes.windll.kernel32.DeleteFileW
    except Exception:  # noqa: BLE001 非 Windows / 无 kernel32
        return
    cleaned = 0
    for dirpath, _dirs, files in os.walk(RESOURCE_DIR):
        for name in files:
            try:
                if delete(str(Path(dirpath) / name) + ":Zone.Identifier"):
                    cleaned += 1
            except Exception:  # noqa: BLE001 单文件失败不影响启动
                pass
    cfg["motwCleared"] = motw_key
    save_config(cfg)
    if cleaned:
        log_line("已解除 %d 个文件的下载标记（Mark-of-the-Web）" % cleaned)


def ask_open_web(reason: str) -> None:
    """桌面窗口起不来时给一次中文说明，并让用户选择是否打开在线版。"""
    log_line("窗口启动失败：%s" % reason)
    text = (
        "%s\n\n"
        "桌面窗口依赖 Windows 自带的 .NET Framework 4.7.2+ 与 WebView2 组件。\n"
        "· 安装 .NET Framework 4.8 后重新打开「人生日历」即可；\n"
        "· 或点「是」用浏览器打开在线版（日历仍可导入 / 导出 md 文件）。\n\n"
        "诊断日志：%s" % (reason, CONFIG_DIR / "desktop.log")
    )
    try:
        import ctypes

        answer = ctypes.windll.user32.MessageBoxW(
            None, text, APP_NAME, 0x04 | 0x40)  # MB_YESNO | MB_ICONINFORMATION
    except Exception:  # noqa: BLE001
        return
    if answer == 6:  # IDYES
        webbrowser.open(WEB_URL)


def run_pywebview(url: str, fresh_profile: bool = False) -> None:
    """默认渲染路径：pywebview(Edge WebView2) + 原生能力桥。

    固定复用持久化 WebView2 用户目录（CONFIG_DIR/edge-profile）：pywebview 默认
    private_mode 每次启动都在 %TEMP% 新建全新浏览器配置，WebView2 要重新初始化
    几十个组件目录，冷启动慢且偶发初始化卡死（窗口永远不出现）。持久化目录
    首次之后不再重建，启动稳定在 1 秒级。fresh_profile 是看门狗恢复用的一次性目录。
    """
    webview = _webview()
    window_holder: dict = {}
    bridge = Bridge(window_holder)
    window = webview.create_window(
        APP_NAME, url,
        js_api=bridge,
        width=1180, height=800, min_size=(375, 600),
        background_color="#faf7f5")
    window_holder["window"] = window
    if fresh_profile:
        webview.start(func=_startup_watchdog, args=(window, True), gui="edgechromium")
    else:
        profile = CONFIG_DIR / "edge-profile"
        profile.mkdir(parents=True, exist_ok=True)
        webview.start(func=_startup_watchdog, args=(window, False),
                      gui="edgechromium", private_mode=False, storage_path=str(profile))


STARTUP_SHOWN_TIMEOUT = 20
STARTUP_LOADED_TIMEOUT = 40


def _startup_watchdog(window, fresh_profile: bool) -> None:
    """启动看门狗：窗口/页面超时未就绪时自动恢复，绝不让用户对着空气等。

    固定配置目录被锁死/损坏时 WebView2 初始化可能永远不完成；超时后换一次性
    临时配置重启一次（带 --fresh-profile，只此一次，不会循环）。备用配置也
    超时则记日志并给中文说明 + 在线版兜底。
    """
    if not window.events.shown.wait(STARTUP_SHOWN_TIMEOUT):
        reason = "窗口 %d 秒未出现" % STARTUP_SHOWN_TIMEOUT
    elif not window.events.loaded.wait(STARTUP_LOADED_TIMEOUT):
        reason = "页面 %d 秒未加载完成" % STARTUP_LOADED_TIMEOUT
    else:
        return
    if window.events.closed.is_set():
        return
    log_line("启动看门狗：%s（fresh_profile=%s）" % (reason, fresh_profile))
    if fresh_profile:
        ask_open_web("桌面窗口启动超时：%s" % reason)
        return
    release_single_instance()
    cmd = [sys.executable]
    if not getattr(sys, "frozen", False):
        cmd.append(str(Path(__file__).resolve()))
    try:
        subprocess.Popen(cmd + ["--skip-fixup", "--fresh-profile"], close_fds=True)
    except Exception as exc:  # noqa: BLE001 重启失败至少留下诊断日志
        log_line("看门狗重启失败：%r" % (exc,))
        return
    os._exit(0)


_instance_mutex = None


def acquire_single_instance() -> bool:
    """Windows 命名互斥体单实例：防止多次双击并发启动、并发写更新脚本互相踩踏。"""
    global _instance_mutex
    if os.name != "nt":
        return True
    try:
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.restype = ctypes.c_void_p
        handle = kernel32.CreateMutexW(None, False, APP_ID + "-SingleInstance")
        last_error = ctypes.get_last_error()
        if not handle:
            return True
        if last_error == 183:  # ERROR_ALREADY_EXISTS
            return False
        _instance_mutex = handle  # 持有到进程退出，系统自动释放
        return True
    except Exception:  # noqa: BLE001 互斥体不可用时不拦启动
        return True


def release_single_instance() -> None:
    """看门狗重启前释放互斥体，避免新进程被自己尚未退出的旧实例拦下。"""
    global _instance_mutex
    if _instance_mutex:
        try:
            import ctypes

            ctypes.windll.kernel32.CloseHandle(ctypes.c_void_p(_instance_mutex))
        except Exception:  # noqa: BLE001
            pass
        _instance_mutex = None


def focus_existing_window() -> None:
    """第二个实例退出前把已运行的窗口带到前台。"""
    try:
        import ctypes

        user32 = ctypes.windll.user32
        hwnd = user32.FindWindowW(None, APP_NAME)
        if hwnd:
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            user32.SetForegroundWindow(hwnd)
    except Exception:  # noqa: BLE001
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description=APP_NAME + " 桌面版")
    parser.add_argument("--cleanup", nargs="*", default=[], help="清理更新残留文件")
    parser.add_argument("--port", type=int, default=0, help="调试用固定端口")
    parser.add_argument("--skip-fixup", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--fresh-profile", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    if not acquire_single_instance():
        focus_existing_window()
        return 0

    strip_motw()
    if not args.skip_fixup:
        # 套娃安装（LifeCalendar-*/人生日历/）先归位成一个主文件夹再继续（归位时进程直接退出）
        maybe_relayout()
        # 旧版命名（LifeCalendar-<版本>-x64）的主文件夹归一改名为「人生日历」（改名时进程直接退出）
        maybe_normalize_name()

    # 更新残留清理放后台线程：删除偶发重试（文件被占用）不阻塞窗口启动
    if args.cleanup:
        threading.Thread(target=cleanup_files,
                         args=([p for p in args.cleanup if p],), daemon=True).start()
    threading.Thread(target=cleanup_update_leftovers, daemon=True).start()

    # 局域网音乐互取：MD 目录来自上次保存位置；只读音频，配对码鉴权。
    global MUSIC_BASE_DIR
    saved_file = load_config().get("file") or ""
    if saved_file and Path(saved_file).is_file():
        MUSIC_BASE_DIR = Path(saved_file).parent
    lan_music_server = start_lan_music_server()

    try:
        server, url = start_server(args.port)
    except Exception as exc:  # noqa: BLE001
        log_line("本地服务启动失败：%r" % (exc,))
        show_message(APP_NAME, "本地服务启动失败：\n%s" % exc)
        return 1

    try:
        release = netfx_release()
        if release < MIN_NETFX_RELEASE:
            ask_open_web(
                "当前系统未检测到可用的 .NET Framework 4.7.2+"
                "（Release=%d）。" % release)
            return 0
        try:
            run_pywebview(url, fresh_profile=args.fresh_profile)
            return 0
        except BaseException as exc:  # noqa: BLE001 缺组件时给中文说明
            ask_open_web("桌面窗口启动失败：%s" % exc)
            return 1
    finally:
        try:
            server.shutdown()
        except Exception:  # noqa: BLE001
            pass
        if lan_music_server is not None:
            try:
                lan_music_server.shutdown()
            except Exception:  # noqa: BLE001
                pass


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001 绝不把英文 Traceback 弹给用户
        log_line("未捕获异常：%r" % (exc,))
        show_message(APP_NAME, "启动失败：\n%s\n\n诊断日志：%s"
                     % (exc, CONFIG_DIR / "desktop.log"))
        raise SystemExit(1)
