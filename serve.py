#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""人生日历 · 本地服务

托管网站静态文件（index.html、assets/…），提供本机停止接口，
以及图片附件的读（/api/image）写（/api/asset）接口——MD 外置图片就落在服务目录里。

「找电影」的片源已经改成 TMDB，由浏览器直连官方接口（api.tmdb.org 国内可直连、
返回 CORS 头），不再需要本机代理豆瓣，所以这里没有任何第三方请求。

    python serve.py                # http://127.0.0.1:8765
    python serve.py --port 8080
    python serve.py --host 0.0.0.0 # 允许局域网访问

只用标准库，无需安装依赖。
"""

from __future__ import annotations

import argparse
import base64
import gzip
import json
import mimetypes
import os
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
USER_AGENT = "LifeCalendar/3.0"

LOCAL_ORIGIN = re.compile(r"^(?:null|https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?)$", re.I)

IMAGE_MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/x-icon",
}

ASSET_NAME_RE = re.compile(r"^[0-9a-f]{16}\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)$")
ASSET_DIR_RE = re.compile(r"^[^\\/]{1,80}\.assets$")
ASSET_MAX_BYTES = 8 * 1024 * 1024
DATA_URI_RE = re.compile(r"^data:image/[a-z0-9.+-]+;base64,", re.I)


def health_url(host: str, port: int) -> str:
    return "http://%s:%d/" % ("127.0.0.1" if host in ("0.0.0.0", "::") else host, port)


def running_instance(host: str, port: int) -> bool:
    """端口上是否已经有本服务在跑（重复双击启动脚本时复用）。"""
    request = urllib.request.Request(health_url(host, port), headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=1.5) as response:
            return response.status == 200
    except (urllib.error.URLError, OSError, ValueError):
        return False


class Handler(BaseHTTPRequestHandler):
    server_version = "LifeCalendar/3.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:  # 安静一点，只留错误
        if args and isinstance(args[0], str) and args[0].startswith(("4", "5")):
            sys.stderr.write("%s - %s\n" % (self.log_date_time_string(), fmt % args))

    # ---------- 基础响应 ----------

    def send_bytes(self, status: int, body: bytes, content_type: str,
                   cache_control: str = "no-store", head_only: bool = False,
                   compress: bool = False, extra: dict[str, str] | None = None) -> None:
        encoding = ""
        if compress and len(body) > 1024 and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            body = gzip.compress(body, 6)
            encoding = "gzip"
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        if encoding:
            self.send_header("Content-Encoding", encoding)
            self.send_header("Vary", "Accept-Encoding")
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def send_json(self, status: int, payload: object, head_only: bool = False) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_bytes(status, body, "application/json; charset=utf-8", "no-store",
                        head_only, compress=True)

    # ---------- 路由 ----------

    def do_GET(self) -> None:  # noqa: N802
        self.handle_request(head_only=False)

    def do_HEAD(self) -> None:  # noqa: N802
        self.handle_request(head_only=True)

    def handle_request(self, head_only: bool) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/api/stop":
            # 「停止人生日历.vbs」请求的就是这个短路径（无 Origin 头的本机脚本）。
            self.handle_stop(head_only)
            return
        if path == "/api/image":
            self.handle_image(head_only)
            return
        if path == "/api/asset":
            self.send_json(405, {"error": "只支持 POST 写入附件"})
            return
        try:
            self.handle_static(path, head_only)
        except BrokenPipeError:
            pass

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path != "/api/asset":
            self.send_json(404, {"error": "not found"})
            return
        self.handle_asset_write()

    def local_only(self, what: str) -> bool:
        """图片/附件接口只认本机回环客户端 + 本机页面 Origin。"""
        remote = self.client_address[0] if self.client_address else ""
        if remote not in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            self.send_json(403, {"error": "只允许本机" + what})
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if origin and not LOCAL_ORIGIN.match(origin):
            self.send_json(403, {"error": "只允许本机页面" + what})
            return False
        return True

    def handle_asset_write(self) -> None:
        """把图片字节写进服务目录下的 <base>.assets/ 附件文件夹（内容哈希命名去重）。"""
        if not self.local_only("写入图片"):
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        # base64 膨胀 4/3，再加 JSON 包装余量。
        if length <= 0 or length > ASSET_MAX_BYTES * 4 // 3 + 65536:
            self.send_json(400, {"error": "附件为空或超过 8 MB"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            self.send_json(400, {"error": "请求格式不正确"})
            return
        directory = str(payload.get("dir") or "")
        name = str(payload.get("name") or "")
        data_url = str(payload.get("dataUrl") or "")
        if not ASSET_DIR_RE.match(directory) or ".." in directory:
            self.send_json(400, {"error": "附件目录名不合法"})
            return
        if not ASSET_NAME_RE.match(name):
            self.send_json(400, {"error": "附件文件名不合法"})
            return
        if not DATA_URI_RE.match(data_url):
            self.send_json(400, {"error": "只支持 base64 图片数据"})
            return
        try:
            data = base64.b64decode(data_url.split(",", 1)[1], validate=True)
        except (ValueError, IndexError):
            self.send_json(400, {"error": "图片数据损坏"})
            return
        if not data or len(data) > ASSET_MAX_BYTES:
            self.send_json(400, {"error": "附件为空或超过 8 MB"})
            return
        folder = BASE_DIR / directory
        target = folder / name
        try:
            if target.is_file() and target.stat().st_size == len(data):
                self.send_json(200, {"ok": True, "existing": True})
                return
            folder.mkdir(parents=True, exist_ok=True)
            tmp = folder / (name + ".tmp-%d" % int(time.time() * 1000))
            tmp.write_bytes(data)
            os.replace(tmp, target)
        except OSError as exc:
            self.send_json(500, {"error": "写入失败：" + str(exc)})
            return
        self.send_json(200, {"ok": True})

    def handle_image(self, head_only: bool) -> None:
        """按绝对路径读本机图片：MD 里写了 C:\\… 这类路径时网页也能显示。

        只认本机回环客户端 + 本机页面 Origin；只读图片扩展名、上限 8 MB。"""
        remote = self.client_address[0] if self.client_address else ""
        if remote not in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            self.send_json(403, {"error": "只允许本机读取图片"}, head_only)
            return
        origin = (self.headers.get("Origin") or "").strip()
        if origin and not LOCAL_ORIGIN.match(origin):
            self.send_json(403, {"error": "只允许本机页面读取图片"}, head_only)
            return
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        raw = (query.get("path") or [""])[0].strip().strip('"').strip("'")
        if not raw:
            self.send_json(400, {"error": "缺少图片路径"}, head_only)
            return
        target = Path(raw.replace("/", os.sep))
        if not target.is_absolute():
            self.send_json(400, {"error": "只支持绝对路径"}, head_only)
            return
        mime = IMAGE_MIME.get(target.suffix.lower())
        if not mime:
            self.send_json(400, {"error": "不支持的图片类型"}, head_only)
            return
        try:
            stat = target.stat()
            if not target.is_file() or stat.st_size > 8 * 1024 * 1024:
                self.send_json(404, {"error": "找不到图片文件或超过 8 MB"}, head_only)
                return
            body = target.read_bytes()
        except OSError:
            self.send_json(404, {"error": "找不到图片文件"}, head_only)
            return
        etag = '"img-%x-%x"' % (int(stat.st_mtime * 1000), stat.st_size)
        if (self.headers.get("If-None-Match") or "").strip() == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "private, max-age=300")
            self.end_headers()
            return
        self.send_bytes(200, body, mime, "private, max-age=300", head_only,
                        extra={"ETag": etag})

    def handle_stop(self, head_only: bool) -> None:
        """无控制台启动（pythonw）时，用这个接口优雅停掉本地服务。"""
        remote = self.client_address[0] if self.client_address else ""
        if remote not in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            self.send_json(403, {"error": "只允许本机停止服务"}, head_only)
            return
        origin = (self.headers.get("Origin") or "").strip()
        if origin and not LOCAL_ORIGIN.match(origin):
            self.send_json(403, {"error": "只允许本机页面停止服务"}, head_only)
            return
        self.send_json(200, {"ok": True, "stopping": True}, head_only)
        threading.Timer(0.2, shutdown_server).start()

    def handle_static(self, path: str, head_only: bool) -> None:
        if path == "/":
            path = "/index.html"
        # 浏览器对中文路径（如「人生日历.assets/…」）做百分号编码，先解码再落盘定位。
        relative = urllib.parse.unquote(path.lstrip("/"))
        target = (BASE_DIR / relative).resolve()
        try:
            inside = os.path.commonpath([str(BASE_DIR), str(target)]) == str(BASE_DIR)
        except ValueError:
            inside = False
        if not inside:
            self.send_json(404, {"error": "not found"}, head_only)
            return
        if any(part.startswith(".") for part in target.relative_to(BASE_DIR).parts):
            self.send_json(404, {"error": "not found"}, head_only)
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            self.send_json(404, {"error": "not found"}, head_only)
            return
        content_type = IMAGE_MIME.get(target.suffix.lower()) or \
            mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "image/svg+xml"):
            if "charset" not in content_type:
                content_type += "; charset=utf-8"
        suffix = target.suffix.lower()
        if suffix in (".html", ".js", ".css", ".json"):
            cache_control = "no-cache"
        else:
            cache_control = "public, max-age=86400"
        try:
            body = target.read_bytes()
            stat = target.stat()
        except OSError:
            self.send_json(404, {"error": "not found"}, head_only)
            return
        # 浏览器刷新时用 ETag 换 304，不必重新下载 vditor 等大文件。
        etag = '"%x-%x"' % (int(stat.st_mtime * 1000), stat.st_size)
        if (self.headers.get("If-None-Match") or "").strip() == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache_control)
            self.send_header("Vary", "Accept-Encoding")
            self.end_headers()
            return
        compressible = content_type.startswith("text/") or content_type in (
            "application/javascript", "image/svg+xml")
        self.send_bytes(200, body, content_type, cache_control, head_only,
                        compress=compressible, extra={"ETag": etag})


class LocalServer(ThreadingHTTPServer):
    """Windows 的 SO_REUSEADDR 允许别的进程重复绑定同一端口，这里改成独占绑定。"""

    allow_reuse_address = os.name != "nt"

    def server_bind(self) -> None:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


SERVER: ThreadingHTTPServer | None = None
LOG_DIR = BASE_DIR / ".run"


def setup_stdio() -> None:
    """pythonw.exe 没有控制台：sys.stdout / sys.stderr 可能是 None，print 会直接抛错。"""
    if sys.stdout is not None and sys.stderr is not None:
        return
    try:
        LOG_DIR.mkdir(exist_ok=True)
        stream = open(LOG_DIR / "serve.log", "a", encoding="utf-8", buffering=1)
    except OSError:
        stream = open(os.devnull, "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream


def shutdown_server() -> None:
    server = SERVER
    if server is not None:
        server.shutdown()


def open_browser(address: str) -> None:
    try:
        webbrowser.open(address)
    except Exception as exc:  # noqa: BLE001 打不开浏览器不影响服务
        sys.stderr.write("无法自动打开浏览器（%s），请手动访问 %s\n" % (exc, address))


def main() -> int:
    setup_stdio()
    global SERVER
    parser = argparse.ArgumentParser(description="人生日历本地服务：托管静态站点")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址，默认 127.0.0.1")
    parser.add_argument("--port", type=int, default=8765, help="端口，默认 8765")
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    args = parser.parse_args()

    address = "http://%s:%d/" % ("127.0.0.1" if args.host in ("0.0.0.0", "::") else args.host, args.port)

    if running_instance(args.host, args.port):
        print("人生日历已经在运行：%s" % address)
        if not args.no_browser:
            open_browser(address)
        return 0

    try:
        server = LocalServer((args.host, args.port), Handler)
    except OSError as exc:
        sys.stderr.write("端口 %d 无法使用：%s\n" % (args.port, exc))
        return 1
    server.daemon_threads = True
    SERVER = server
    print("人生日历已启动：%s" % address)
    print("按 Ctrl+C 停止。")
    if not args.no_browser:
        threading.Timer(0.3, open_browser, (address,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
