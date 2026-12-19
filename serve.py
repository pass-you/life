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
import secrets
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import cast_hub

BASE_DIR = Path(__file__).resolve().parent
USER_AGENT = "LifeCalendar/3.0"

# 不认 Origin:null（沙盒 iframe / file:// 页面会冒充本机身份调写删接口）；无 Origin 的本机脚本仍放行。
LOCAL_ORIGIN = re.compile(r"^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$", re.I)

IMAGE_MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/x-icon",
}

ASSET_NAME_RE = re.compile(r"^[0-9a-f]{16}\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)$")
ASSET_DIR_RE = re.compile(r"^[^\\/]{1,80}\.assets$")
ASSET_MAX_BYTES = 8 * 1024 * 1024
DATA_URI_RE = re.compile(r"^data:image/[a-z0-9.+-]+;base64,", re.I)

# ---- 本地媒体库（<MD名>.music/ 音频、<MD名>.ebooks/ 书籍，本体永不进 git） ----
# 书籍库内部分类：ebooks/ 书籍本体、pictures/ 封面；旧分类 files/covers 与平铺文件仍可读（迁移由前端做）。
MUSIC_MIME = {
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac",
    ".flac": "audio/flac", ".ogg": "audio/ogg", ".opus": "audio/ogg",
    ".wav": "audio/wav", ".webm": "audio/webm",
    ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
    ".epub": "application/epub+zip", ".pdf": "application/pdf",
    ".mobi": "application/x-mobipocket-ebook", ".azw3": "application/vnd.amazon.ebook",
    ".fb2": "application/x-fictionbook+xml", ".cbz": "application/vnd.comicbook+zip",
    ".txt": "text/plain", ".md": "text/markdown",
    # Fushi 沉浸学习：视频 / 字幕 / Yomitan 词典 zip 复用同一存储与流式端点。
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".srt": "application/x-subrip", ".vtt": "text/vtt", ".ass": "text/x-ssa",
    ".zip": "application/zip", ".lrc": "text/plain",
}
MUSIC_NAME_RE = re.compile(
    r"[0-9a-f]{16}\.(?:mp3|m4a|aac|flac|ogg|opus|wav|webm|jpg|png|webp"
    r"|epub|pdf|mobi|azw3|fb2|cbz|txt|md"
    r"|mp4|mov|m4v|mkv|srt|vtt|ass|zip|lrc)")
MUSIC_DIR_RE = re.compile(r"^[^\\/]{1,80}\.music$|^[^\\/]{1,80}\.ebooks(?:/(?:ebooks|pictures|files|covers))?$")
LAN_PORT_DEFAULT = 8766
MUSIC_KEY_FILE = BASE_DIR / ".run" / "music-key"
CAST_CODE_FILE = BASE_DIR / ".run" / "cast-code"

# 桌面客户端把用户选择的 MD 路径记在自己的配置里；serve.py 复用这份信息，
# 让音乐目录跟着 MD 实际位置走（否则只扫项目目录，MD 在别处时误报"本机没有音频"）。
DESKTOP_CONFIG = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) \
    / "LifeCalendar" / "config.json"


def music_base_dirs() -> list[Path]:
    """音乐文件夹的候选父目录：MD 所在目录（若已知）优先，其次服务目录。"""
    bases = []
    try:
        cfg = json.loads(DESKTOP_CONFIG.read_text(encoding="utf-8"))
        md = cfg.get("file") or ""
        if isinstance(md, str) and md:
            parent = Path(md).parent
            if parent.is_dir():
                bases.append(parent)
    except (OSError, ValueError):
        pass
    if BASE_DIR not in bases:
        bases.append(BASE_DIR)
    return bases


_MUSIC_KEY_CACHE = ""  # music_key() 的内存缓存：配对码文件写不进去时也不换码


def music_key() -> str:
    """局域网互取配对码：6 位数字，与投屏配对码同款式；生成一次持久保存。"""
    global _MUSIC_KEY_CACHE
    try:
        value = MUSIC_KEY_FILE.read_text(encoding="utf-8").strip()
        if re.fullmatch(r"[0-9]{6}", value):
            _MUSIC_KEY_CACHE = value
            return value
    except OSError:
        pass
    # 落盘失败也复用同一配对码（内存缓存），否则每次调用换新码，对端永远配不上。
    if _MUSIC_KEY_CACHE:
        return _MUSIC_KEY_CACHE
    # 旧 16 位码文件不再识别：升级后换新 6 位码并覆写，对端按面板新码重配一次。
    value = "%06d" % secrets.randbelow(1000000)
    _MUSIC_KEY_CACHE = value
    try:
        MUSIC_KEY_FILE.parent.mkdir(exist_ok=True)
        MUSIC_KEY_FILE.write_text(value, encoding="utf-8")
    except OSError:
        pass
    return value


def lan_addresses(port: int) -> list[str]:
    """本机局域网地址（供配对面板展示）。"""
    out = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and ip not in [a.split(":")[0] for a in out]:
                out.append("%s:%d" % (ip, port))
    except OSError:
        pass
    return out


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
        # log_request 的参数是 (path, status, size)：状态码在 args[1]，判 args[0] 永远记不到错误。
        if len(args) > 1 and isinstance(args[1], str) and args[1].startswith(("4", "5")):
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

    def send_json(self, status: int, payload: object, head_only: bool = False,
                  extra: dict[str, str] | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_bytes(status, body, "application/json; charset=utf-8", "no-store",
                        head_only, compress=True, extra=extra)

    # ---------- 路由 ----------

    def do_GET(self) -> None:  # noqa: N802
        self.handle_request(head_only=False)

    def do_HEAD(self) -> None:  # noqa: N802
        self.handle_request(head_only=True)

    # 局域网实例只服务音乐接口：静态文件 / 日记 / 图片绝不暴露给局域网。
    lan_only = False

    def handle_request(self, head_only: bool) -> None:
        path = self.path.split("?", 1)[0]
        if self.lan_only and not path.startswith("/api/music/") and not path.startswith("/api/cast/"):
            self.send_json(404, {"error": "not found"}, head_only)
            return
        if path.startswith("/api/cast/"):
            self.handle_cast(path, head_only)
            return
        if path == "/api/stop":
            # 「停止人生日历.vbs」请求的就是这个短路径（无 Origin 头的本机脚本）。
            self.handle_stop(head_only)
            return
        if path == "/api/image":
            self.handle_image(head_only)
            return
        if path == "/api/asset":
            self.send_json(405, {"error": "只支持 POST 写入附件"}, head_only)
            return
        if path.startswith("/api/music/"):
            self.handle_music_get(path, head_only)
            return
        if path.startswith("/api/weread/"):
            self.handle_weread(path, head_only)
            return
        try:
            self.handle_static(path, head_only)
        except BrokenPipeError:
            pass

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/cast/"):
            self.send_json(404, {"error": "not found"})
            return
        if self.lan_only:
            # 局域网只读：写入 / 删除只允许本机页面。
            if path.startswith("/api/music/"):
                self.send_json(403, {"error": "局域网只允许读取音频"})
            else:
                self.send_json(404, {"error": "not found"})
            return
        if path == "/api/asset":
            self.handle_asset_write()
            return
        if path == "/api/music/write":
            self.handle_music_write()
            return
        if path == "/api/music/delete":
            self.handle_music_delete()
            return
        self.send_json(404, {"error": "not found"})

    def do_OPTIONS(self) -> None:  # noqa: N802
        # 局域网互取：对端页面（另一台机器的 127.0.0.1 源）跨域读音频，预检放行。
        path = self.path.split("?", 1)[0]
        if not path.startswith("/api/music/"):
            self.send_json(404, {"error": "not found"})
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin") or "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Music-Key, Range")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---------- 投屏（cast_hub） ----------

    def handle_cast(self, path: str, head_only: bool) -> None:
        remote = self.client_address[0] if self.client_address else ""
        loopback = cast_hub.is_loopback(remote)
        hub = cast_hub.get_hub(CAST_CODE_FILE, socket.gethostname())
        if path == "/api/cast/hub":
            if cast_hub.is_upgrade(self.headers):
                origin = (self.headers.get("Origin") or "").strip()
                # 本机页面走主站端口（回环 + Origin 校验）；手机/对端凭配对码走局域网端口。
                loopback_ui = loopback and (not origin or LOCAL_ORIGIN.match(origin))
                hub.serve_ws(self.rfile, self.wfile, self.connection,
                             self.headers, self.client_address, loopback_ui)
                self.close_connection = True
                return
            self.send_json(400, {"error": "需要 WebSocket 升级"}, head_only)
            return
        if path == "/api/cast/info":
            if loopback:
                origin = (self.headers.get("Origin") or "").strip()
                if origin and not LOCAL_ORIGIN.match(origin):
                    self.send_json(403, {"error": "只允许本机页面读取投屏信息"}, head_only)
                    return
            self.send_json(200, hub.info_payload(loopback, LAN_PORT_DEFAULT,
                                                 lan_addresses(LAN_PORT_DEFAULT)), head_only)
            return
        self.send_json(404, {"error": "not found"}, head_only)


    # ---------- 微信读书白名单代理（读书模块在线书源） ----------
    # 微信读书网页接口不返回 CORS 头，浏览器直连被拦。这里只放行固定的
    # search / category 路径与受限参数，不做通用代理（防 SSRF）；仅本机页面可用。

    WEREAD_UPSTREAM = "https://weread.qq.com/web/"
    WEREAD_MAX_BYTES = 8 * 1024 * 1024

    def weread_auth(self, head_only: bool) -> bool:
        remote = self.client_address[0] if self.client_address else ""
        origin = (self.headers.get("Origin") or "").strip()
        if remote in ("127.0.0.1", "::1", "::ffff:127.0.0.1") and (
                not origin or LOCAL_ORIGIN.match(origin)):
            return True
        self.send_json(403, {"error": "只允许本机页面使用书源代理"}, head_only)
        return False

    def weread_upstream_url(self, path: str) -> str:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        if path == "/api/weread/search":
            keyword = (query.get("keyword") or [""])[0].strip()
            max_idx = (query.get("maxIdx") or ["0"])[0]
            count = (query.get("count") or ["20"])[0]
            if not keyword or len(keyword) > 100:
                return ""
            if not re.fullmatch(r"\d{1,5}", max_idx) or not re.fullmatch(r"\d{1,2}", count):
                return ""
            if not 1 <= int(count) <= 40 or int(max_idx) > 100000:
                return ""
            return (self.WEREAD_UPSTREAM + "search/global?keyword=" +
                    urllib.parse.quote(keyword) + "&maxIdx=" + max_idx +
                    "&fragmentSize=120&count=" + count)
        if path == "/api/weread/category":
            cat_id = (query.get("id") or [""])[0]
            if not re.fullmatch(r"all|\d{1,10}", cat_id):
                return ""
            return self.WEREAD_UPSTREAM + "category/" + cat_id
        return ""

    def handle_weread(self, path: str, head_only: bool) -> None:
        if not self.weread_auth(head_only):
            return
        if path == "/api/weread/probe":
            self.send_json(200, {"ok": True}, head_only)
            return
        url = self.weread_upstream_url(path)
        if not url:
            self.send_json(400, {"error": "不支持的书源请求"}, head_only)
            return
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=20) as response:
                data = response.read(self.WEREAD_MAX_BYTES)
                mime = response.headers.get("Content-Type", "") or "application/octet-stream"
        except Exception as exc:  # noqa: BLE001 网络失败如实上报
            self.send_json(502, {"error": "书源请求失败：" + str(exc)}, head_only)
            return
        self.send_bytes(200, data, mime.split(";")[0] + ("; charset=utf-8" if "charset" not in mime and
                        ("json" in mime or "html" in mime or "text" in mime) else ""),
                        "no-store", head_only, compress=True)
    # ---------- 本地音乐库 ----------

    def music_cors(self) -> dict[str, str]:
        origin = (self.headers.get("Origin") or "").strip()
        headers = {"Access-Control-Allow-Origin": origin or "*",
                   "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length"}
        if origin:
            headers["Vary"] = "Origin"
        return headers

    def music_auth(self, head_only: bool) -> bool:
        """主站端口：本机页面直通；局域网实例：一律凭配对码（防本机恶意网页绕过）。"""
        remote = self.client_address[0] if self.client_address else ""
        if not self.lan_only and remote in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            origin = (self.headers.get("Origin") or "").strip()
            if origin and not LOCAL_ORIGIN.match(origin):
                self.send_json(403, {"error": "只允许本机页面访问音乐库"}, head_only, extra=self.music_cors())
                return False
            return True
        key = (self.headers.get("X-Music-Key") or "").strip()
        if key and secrets.compare_digest(key, music_key()):
            return True
        self.send_json(403, {"error": "配对码不正确或缺失"}, head_only, extra=self.music_cors())
        return False

    def music_target(self) -> tuple[Path | None, str]:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        directory = (query.get("dir") or [""])[0]
        name = (query.get("name") or [""])[0]
        if not MUSIC_DIR_RE.match(directory) or ".." in directory:
            return None, "音乐目录名不合法"
        if name and not MUSIC_NAME_RE.fullmatch(name):
            return None, "音乐文件名不合法"
        base = music_base_dirs()[0]
        return base / directory / name if name else base / directory, ""

    def handle_music_get(self, path: str, head_only: bool) -> None:
        if path == "/api/music/info":
            # 本机页面拿配对码与局域网地址；远端只能确认服务在线。
            remote = self.client_address[0] if self.client_address else ""
            local = remote in ("127.0.0.1", "::1", "::ffff:127.0.0.1")
            if local:
                origin = (self.headers.get("Origin") or "").strip()
                if origin and not LOCAL_ORIGIN.match(origin):
                    self.send_json(403, {"error": "只允许本机页面读取配对信息"}, head_only, extra=self.music_cors())
                    return
            payload = {"ok": True, "serve": True}
            if local:
                payload["key"] = music_key()
                payload["lan"] = lan_addresses(LAN_PORT_DEFAULT)
                payload["lanPort"] = LAN_PORT_DEFAULT
            self.send_json(200, payload, head_only)
            return
        if path == "/api/music/list":
            if not self.music_auth(head_only):
                return
            folder, error = self.music_target()
            if error:
                self.send_json(400, {"error": error}, head_only, extra=self.music_cors())
                return
            files = {}
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            dir_name = (query.get("dir") or [""])[0]
            for base in music_base_dirs():
                folder = base / dir_name
                if not folder.is_dir():
                    continue
                for entry in folder.iterdir():
                    if entry.is_file() and MUSIC_NAME_RE.fullmatch(entry.name):
                        # sub 标记所在子目录；根平铺为 ''（前端据此触发迁移）。
                        files.setdefault(entry.name, {"size": entry.stat().st_size, "sub": ""})
                    elif entry.is_dir() and entry.name in ("ebooks", "pictures", "files", "covers"):
                        for sub in entry.iterdir():
                            if sub.is_file() and MUSIC_NAME_RE.fullmatch(sub.name):
                                files.setdefault(sub.name, {"size": sub.stat().st_size, "sub": entry.name})
            files = [{"name": name, "size": info["size"], "sub": info["sub"]}
                     for name, info in sorted(files.items())]
            body = json.dumps({"ok": True, "files": files}, ensure_ascii=False).encode("utf-8")
            self.send_bytes(200, body, "application/json; charset=utf-8", "no-store",
                            head_only, compress=True, extra=self.music_cors())
            return
        if path == "/api/music/file":
            if not self.music_auth(head_only):
                return
            target, error = self.music_target()
            if error or target is None or not target.name:
                self.send_json(400, {"error": error or "缺少文件名"}, head_only, extra=self.music_cors())
                return
            if not target.is_file():
                # 跨基目录 / 跨布局兜底：新旧分类与根平铺都找（对端可能仍是旧布局）。
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                rel_dir = (query.get("dir") or [""])[0]
                stem = re.sub(r"/(?:ebooks|pictures|files|covers)$", "", rel_dir)
                if stem.endswith(".ebooks") and stem != rel_dir:
                    cover = target.suffix.lower() in (".jpg", ".png", ".webp")
                    rel_dirs = [stem + ("/pictures" if cover else "/ebooks"),
                                stem + ("/covers" if cover else "/files"), stem]
                else:
                    rel_dirs = [rel_dir]
                found = None
                for base in music_base_dirs():
                    for rd in rel_dirs:
                        candidate = base / rd / target.name
                        if candidate.is_file():
                            found = candidate
                            break
                    if found:
                        break
                if found:
                    target = found
            self.serve_music_file(target, head_only)
            return
        self.send_json(404, {"error": "not found"}, head_only)

    def serve_music_file(self, target: Path, head_only: bool) -> None:
        """流式读音频：支持 Range（拖动进度条秒响应），内容哈希命名可长缓存。"""
        cors = self.music_cors()
        mime = MUSIC_MIME.get(target.suffix.lower())
        if not mime:
            self.send_json(400, {"error": "不支持的文件类型"}, head_only, extra=cors)
            return
        try:
            size = target.stat().st_size
            if not target.is_file():
                raise OSError("missing")
        except OSError:
            self.send_json(404, {"error": "找不到音频文件"}, head_only, extra=cors)
            return
        range_header = (self.headers.get("Range") or "").strip()
        start, end = 0, size - 1
        status = 200
        match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header)
        if match and (match.group(1) or match.group(2)):
            if match.group(1):
                start = int(match.group(1))
                end = min(int(match.group(2)), size - 1) if match.group(2) else size - 1
            else:  # bytes=-N 尾部 N 字节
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
        self.send_header("X-Content-Type-Options", "nosniff")
        if status == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        for name, value in cors.items():
            self.send_header(name, value)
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

    def handle_music_write(self) -> None:
        """原始字节写音频/封面（无 8MB 上限，只受磁盘约束）。仅本机页面。"""
        if not self.local_only("写入音频"):
            return
        target, error = self.music_target()
        if error or target is None or not target.name:
            self.send_json(400, {"error": error or "缺少文件名"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self.send_json(400, {"error": "音频数据为空"})
            return
        mime = MUSIC_MIME.get(target.suffix.lower())
        if not mime:
            self.send_json(400, {"error": "不支持的文件类型"})
            return
        folder = target.parent
        try:
            if target.is_file() and target.stat().st_size == length:
                # 内容哈希命名：同名同长度即同内容，收掉请求体后幂等返回。
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                self.send_json(200, {"ok": True, "existing": True})
                return
            folder.mkdir(parents=True, exist_ok=True)
            tmp = folder / (target.name + ".tmp-%d" % int(time.time() * 1000))
            with open(tmp, "wb") as fh:
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                tmp.unlink(missing_ok=True)
                self.send_json(400, {"error": "音频数据不完整"})
                return
            os.replace(tmp, target)
        except OSError as exc:
            self.send_json(500, {"error": "写入失败（磁盘空间不足？）：" + str(exc)})
            return
        self.send_json(200, {"ok": True})

    def handle_music_delete(self) -> None:
        if not self.local_only("删除音频"):
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        except (ValueError, UnicodeDecodeError):
            self.send_json(400, {"error": "请求格式不正确"})
            return
        directory = str(payload.get("dir") or "")
        names = payload.get("names")
        if not MUSIC_DIR_RE.match(directory) or ".." in directory:
            self.send_json(400, {"error": "音乐目录名不合法"})
            return
        if not isinstance(names, list) or not names or len(names) > 5000:
            self.send_json(400, {"error": "删除清单不合法"})
            return
        removed = 0
        for name in names:
            if not isinstance(name, str) or not MUSIC_NAME_RE.fullmatch(name):
                continue
            removed_here = 0
            for base in music_base_dirs():
                target = base / directory / name
                try:
                    target.unlink()
                    removed_here += 1
                except OSError:
                    pass
            removed += removed_here
        if payload.get("pruneEmpty") and re.search(r"\.ebooks/(?:files|covers)$", directory):
            for base in music_base_dirs():
                try:
                    (base / directory).rmdir()  # 只删空目录；非空抛 OSError 忽略
                except OSError:
                    pass
        self.send_json(200, {"ok": True, "removed": removed})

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


class LanHandler(Handler):
    """局域网互取入口：只放行 /api/music/* 的读取，配对码鉴权在 music_auth。"""

    lan_only = True
    server_version = "LifeCalendarMusic/1.0"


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
    global SERVER, LAN_PORT_DEFAULT
    parser = argparse.ArgumentParser(description="人生日历本地服务：托管静态站点")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址，默认 127.0.0.1")
    parser.add_argument("--port", type=int, default=8765, help="端口，默认 8765")
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    parser.add_argument("--no-lan", action="store_true", help="不启动局域网音乐互取服务")
    parser.add_argument("--lan-port", type=int, default=LAN_PORT_DEFAULT, help="局域网音乐端口，默认 8766")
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
    # 局域网互取服务：独立端口只读音频，配对码鉴权；绑定失败不影响主站。
    lan_server = None
    if not args.no_lan and args.host in ("127.0.0.1", "localhost"):
        try:
            lan_server = LocalServer(("0.0.0.0", args.lan_port), LanHandler)
            lan_server.daemon_threads = True
            threading.Thread(target=lan_server.serve_forever, daemon=True).start()
            # 绑定成功后才更新端口号：失败时 info 不会报一个没在监听的端口。
            LAN_PORT_DEFAULT = args.lan_port
            cast_hub.get_hub(CAST_CODE_FILE, socket.gethostname()).lan_port = args.lan_port
            print("局域网音乐互取已开启：端口 %d（配对码在音乐页「同步」面板）" % args.lan_port)
        except OSError as exc:
            sys.stderr.write("局域网音乐端口 %d 不可用（%s），互取功能暂不可用\n" % (args.lan_port, exc))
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
        if lan_server is not None:
            # 同步 shutdown 后再 close：异步线程 shutdown 与 close 并发会竞态。
            lan_server.shutdown()
            lan_server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
