#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""人生日历 · 投屏枢纽（PC 侧，纯标准库 + 可选 Pillow）

手机与电脑互相投屏、互相操作的中继与宿主：
  - WebSocket 服务（RFC6455，标准库实现）挂在既有 HTTP 服务上：
      本机页面  ws://127.0.0.1:<主端口>/api/cast/hub   （回环 + Origin 校验）
      手机设备  ws://<局域网IP>:8766/api/cast/hub      （6 位配对码鉴权）
  - 电脑屏幕采集：Pillow ImageGrab（无 Pillow 时投屏电脑不可用，面板如实提示）。
  - 电脑输入注入：ctypes SendInput（仅配对手机 + 面板「允许操作」开关打开时）。
  - 手机屏幕帧（JPEG 二进制）经枢纽转发给观看中的本机页面；
    本机页面的鼠标/键盘事件经枢纽转发给手机（安卓无障碍服务执行）。

二进制帧格式：b'LCF1' + u16 宽 + u16 高 + JPEG 字节。
控制消息一律 JSON 文本帧，字段 t 为消息类型。

serve.py 与 desktop/main.py 共用本模块；CastHub 每进程一个实例。
"""

from __future__ import annotations

import base64
import ctypes
import hashlib
import io
import json
import secrets
import socket
import struct
import threading
import time
from pathlib import Path

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
FRAME_MAGIC = b"LCF1"
MAX_FRAME_BYTES = 8 * 1024 * 1024
CAPTURE_MAX_WIDTH = 1280
CAPTURE_FPS = 20
CAPTURE_QUALITY = 65
INPUT_RATE_LIMIT = 400  # 每秒最多注入事件数，防失控 flooding


# ---------------- WebSocket 帧编解码（服务端视角） ----------------

def ws_accept(key: str) -> str:
    digest = hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def ws_encode(payload: bytes, opcode: int) -> bytes:
    """服务端 → 客户端：不加掩码。"""
    head = bytearray([0x80 | opcode])
    n = len(payload)
    if n < 126:
        head.append(n)
    elif n < 65536:
        head.append(126)
        head.extend(struct.pack(">H", n))
    else:
        head.append(127)
        head.extend(struct.pack(">Q", n))
    return bytes(head) + payload


class WsConn:
    """一条已握手的连接：rfile/wfile 来自 BaseHTTPRequestHandler（保留缓冲）。"""

    def __init__(self, rfile, wfile, sock):
        self.rfile = rfile
        self.wfile = wfile
        self.sock = sock
        self.wlock = threading.Lock()
        self.alive = True

    def _read_exact(self, n: int) -> bytes:
        data = self.rfile.read(n)
        if data is None or len(data) != n:
            raise ConnectionError("ws eof")
        return data

    def read_frame(self) -> tuple[int, bytes]:
        """返回 (opcode, payload)；自动处理掩码、分片与 ping/pong/close。"""
        fragments = bytearray()
        frag_op = None
        while True:
            b1, b2 = self._read_exact(2)
            fin = b1 & 0x80
            opcode = b1 & 0x0F
            masked = b2 & 0x80
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read_exact(8))[0]
            if length > MAX_FRAME_BYTES:
                raise ConnectionError("ws frame too large")
            mask = self._read_exact(4) if masked else b""
            payload = self._read_exact(length) if length else b""
            if masked:
                # 手机→枢纽每帧都要解掩码（20fps×百KB 级）：把 4 字节掩码平铺成
                # 等长掩码流后一次大整数异或，C 层完成，免逐字节 Python 循环。
                m = (mask * (length // 4 + 1))[:length]
                payload = (int.from_bytes(payload, "little")
                           ^ int.from_bytes(m, "little")).to_bytes(length, "little")
            if opcode == 0x8:  # close
                try:
                    self.send_raw(ws_encode(payload[:2], 0x8))
                except OSError:
                    pass
                raise ConnectionError("ws closed")
            if opcode == 0x9:  # ping → pong
                self.send_raw(ws_encode(payload, 0xA))
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode in (0x1, 0x2):
                if fin:
                    return opcode, payload
                frag_op = opcode
                fragments = bytearray(payload)
            elif opcode == 0x0 and frag_op is not None:
                fragments.extend(payload)
                if fin:
                    return frag_op, bytes(fragments)
            else:
                raise ConnectionError("ws bad opcode")

    def send_raw(self, data: bytes) -> None:
        with self.wlock:
            self.wfile.write(data)
            self.wfile.flush()

    def send_json(self, obj: object) -> None:
        self.send_raw(ws_encode(json.dumps(obj, ensure_ascii=False).encode("utf-8"), 0x1))

    def send_binary(self, data: bytes) -> None:
        self.send_raw(ws_encode(data, 0x2))

    def ping(self) -> None:
        self.send_raw(ws_encode(b"", 0x9))

    def close(self) -> None:
        self.alive = False
        try:
            self.send_raw(ws_encode(struct.pack(">H", 1000), 0x8))
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


# ---------------- Windows 输入注入（ctypes SendInput，标准库） ----------------

class _MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", ctypes.c_long), ("dy", ctypes.c_long),
                ("mouseData", ctypes.c_ulong), ("dwFlags", ctypes.c_ulong),
                ("time", ctypes.c_ulong), ("dwExtraInfo", ctypes.c_void_p)]


class _KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", ctypes.c_ushort), ("wScan", ctypes.c_ushort),
                ("dwFlags", ctypes.c_ulong), ("time", ctypes.c_ulong),
                ("dwExtraInfo", ctypes.c_void_p)]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [("mi", _MOUSEINPUT), ("ki", _KEYBDINPUT)]


class _INPUT(ctypes.Structure):
    _fields_ = [("type", ctypes.c_ulong), ("u", _INPUT_UNION)]


def _send_input(*inputs) -> None:
    arr = (_INPUT * len(inputs))(*inputs)
    ctypes.windll.user32.SendInput(len(inputs), arr, ctypes.sizeof(_INPUT))


def _mouse(flags: int, dx: int = 0, dy: int = 0, data: int = 0):
    return _INPUT(type=0, u=_INPUT_UNION(mi=_MOUSEINPUT(
        dx=dx, dy=dy, mouseData=data & 0xFFFFFFFF, dwFlags=flags)))


def _key(vk: int = 0, scan: int = 0, flags: int = 0):
    return _INPUT(type=1, u=_INPUT_UNION(ki=_KEYBDINPUT(
        wVk=vk, wScan=scan, dwFlags=flags)))


_MOUSE_DOWN_UP = {
    0: (0x0002, 0x0004),   # left
    1: (0x0008, 0x0010),   # middle
    2: (0x0020, 0x0040),   # right
}


def inject_event(ev: dict) -> None:
    """执行一条来自配对手机的输入事件（坐标为 0..1 归一化，主屏）。"""
    kind = ev.get("kind")
    if kind == "move":
        x = min(max(float(ev.get("x", 0)), 0.0), 1.0)
        y = min(max(float(ev.get("y", 0)), 0.0), 1.0)
        _send_input(_mouse(0x0001 | 0x8000, int(x * 65535), int(y * 65535)))
    elif kind in ("down", "up"):
        flags = _MOUSE_DOWN_UP.get(int(ev.get("button", 0)), _MOUSE_DOWN_UP[0])
        _send_input(_mouse(flags[0] if kind == "down" else flags[1]))
    elif kind == "click":
        flags = _MOUSE_DOWN_UP.get(int(ev.get("button", 0)), _MOUSE_DOWN_UP[0])
        _send_input(_mouse(flags[0]), _mouse(flags[1]))
    elif kind == "dblclick":
        flags = _MOUSE_DOWN_UP.get(int(ev.get("button", 0)), _MOUSE_DOWN_UP[0])
        _send_input(_mouse(flags[0]), _mouse(flags[1]), _mouse(flags[0]), _mouse(flags[1]))
    elif kind == "wheel":
        delta = int(ev.get("dy", 0))
        _send_input(_mouse(0x0800, data=delta))
        if ev.get("dx"):
            _send_input(_mouse(0x1000, data=int(ev["dx"])))  # HWHEEL
    elif kind == "key":
        vk = int(ev.get("vk", 0))
        if 0 < vk < 256:
            flags = 0 if ev.get("down", True) else 0x0002
            extended = 0x0001 if vk in (0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,
                                        0x2D, 0x2E, 0x5B, 0x5C, 0x6F, 0x90) else 0
            _send_input(_key(vk=vk, flags=flags | extended))
    elif kind == "text":
        text = str(ev.get("text", ""))[:256]
        inputs = []
        for ch in text:
            code = ord(ch)
            if code > 0xFFFF:
                code -= 0x10000
                units = (0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF))
            else:
                units = (code,)
            for unit in units:
                inputs.append(_key(scan=unit, flags=0x0004))
                inputs.append(_key(scan=unit, flags=0x0004 | 0x0002))
        if inputs:
            _send_input(*inputs)


# ---------------- 屏幕采集（Pillow，可选依赖） ----------------

def capture_available() -> bool:
    try:
        from PIL import ImageGrab  # noqa: F401
        return True
    except Exception:
        return False


def grab_jpeg() -> tuple[bytes, int, int, bytes]:
    """返回 (JPEG, 宽, 高, 原始RGB像素)：像素供静止画面判定，免二次采集。"""
    from PIL import ImageGrab
    img = ImageGrab.grab()
    if img.width > CAPTURE_MAX_WIDTH:
        ratio = CAPTURE_MAX_WIDTH / img.width
        img = img.resize((CAPTURE_MAX_WIDTH, max(1, int(img.height * ratio))))
    rgb = img.convert("RGB")
    buf = io.BytesIO()
    rgb.save(buf, "JPEG", quality=CAPTURE_QUALITY)
    return buf.getvalue(), img.width, img.height, rgb.tobytes()


def pack_frame(jpeg: bytes, w: int, h: int) -> bytes:
    return FRAME_MAGIC + struct.pack(">HH", w, h) + jpeg


# ---------------- 枢纽 ----------------

class _Client:
    def __init__(self, cid: str, role: str, name: str, conn: WsConn, addr: str):
        self.id = cid
        self.role = role          # 'ui'（本机页面）| 'phone'（配对手机）
        self.name = name
        self.conn = conn          # ui：页面连接；phone：控制连接
        self.addr = addr
        self.paired = False       # 凭配对码 join（手机控制连接 / 手机观看浮层）
        self.watching: str | None = None   # 'pc' | 'phone'（仅 ui）
        self.watch_phone_id: str | None = None
        self.stream_conn: WsConn | None = None  # phone：帧上传连接
        self.stream_token = ""
        self.streaming = False
        self.stream_size = (0, 0)
        self.last_frame: bytes | None = None  # 最近一帧：新订阅者立即补发，静态画面不黑屏
        self.last_input = 0.0
        self.input_count = 0


class CastHub:
    def __init__(self, code_file: Path, host_name: str = ""):
        self.code_file = code_file
        self.host_name = host_name or "电脑"
        self.lock = threading.RLock()
        self.clients: dict[str, _Client] = {}
        self.allow_control = False
        self.capture_thread: threading.Thread | None = None
        self.capture_stop = threading.Event()
        self.join_attempts: dict[str, list[float]] = {}
        self._watching_pc = False   # 有手机正在看电脑屏幕
        self._code = self._load_code()
        self._seq = 0
        self._capture_gen = 0        # 采集线程代数：旧线程退出不得清掉新线程句柄
        self._last_pc_frame: bytes | None = None
        threading.Thread(target=self._maintenance, daemon=True).start()

    # ---- 配对码：持久化，重启后手机仍能凭原码重连 ----

    def _load_code(self) -> str:
        try:
            value = self.code_file.read_text(encoding="utf-8").strip()
            if len(value) == 6 and value.isdigit():
                return value
        except OSError:
            pass
        value = "%06d" % secrets.randbelow(1000000)
        try:
            self.code_file.parent.mkdir(parents=True, exist_ok=True)
            self.code_file.write_text(value, encoding="utf-8")
        except OSError:
            pass
        return value

    @property
    def code(self) -> str:
        return self._code

    def _next_id(self) -> str:
        with self.lock:
            self._seq += 1
            return "c%d" % self._seq

    # ---- HTTP 侧入口 ----

    def info_payload(self, loopback: bool, lan_port: int, lan: list[str]) -> dict:
        if not loopback:
            return {"ok": True, "serve": True, "cast": True}
        with self.lock:
            clients = [self._client_state(c) for c in self.clients.values()]
            allow = self.allow_control
        return {"ok": True, "cast": True, "code": self._code, "port": lan_port,
                "lan": lan, "host": self.host_name, "allowControl": allow,
                "capture": capture_available(), "clients": clients}

    def _client_state(self, c: _Client) -> dict:
        return {"id": c.id, "role": c.role, "name": c.name,
                "streaming": c.streaming, "watching": c.watching,
                "size": list(c.stream_size) if c.streaming else None}

    def _state_payload(self) -> dict:
        with self.lock:
            return {"t": "state", "allowControl": self.allow_control,
                    "capture": capture_available(),
                    "pcStreaming": self.capture_thread is not None,
                    "watchingPc": self._watching_pc,
                    "clients": [self._client_state(c) for c in self.clients.values()]}

    def _broadcast_ui(self, obj: dict) -> None:
        with self.lock:
            targets = [c for c in self.clients.values() if c.role == "ui"]
        for c in targets:
            try:
                c.conn.send_json(obj)
            except OSError:
                c.conn.alive = False

    def _broadcast_state(self) -> None:
        self._broadcast_ui(self._state_payload())

    # ---- WebSocket 入口（HTTP 处理器完成路由后调用） ----

    def serve_ws(self, rfile, wfile, sock, headers, client_addr, loopback_ui: bool) -> None:
        key = (headers.get("Sec-WebSocket-Key") or "").strip()
        if not key or (headers.get("Upgrade") or "").lower() != "websocket":
            try:
                wfile.write(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                wfile.flush()
            except OSError:
                pass
            return
        try:
            wfile.write(("HTTP/1.1 101 Switching Protocols\r\n"
                         "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                         "Sec-WebSocket-Accept: %s\r\n\r\n" % ws_accept(key)).encode("ascii"))
            wfile.flush()
        except OSError:
            return
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        conn = WsConn(rfile, wfile, sock)
        addr = client_addr[0] if client_addr else ""
        sock.settimeout(45)
        client: _Client | None = None
        try:
            # 首帧必须是 hello（本机页面）或 join（手机配对），5 秒内完成。
            sock.settimeout(5)
            opcode, payload = conn.read_frame()
            if opcode != 0x1:
                raise ConnectionError("expect text hello")
            msg = json.loads(payload.decode("utf-8"))
            if loopback_ui and msg.get("t") == "hello" and msg.get("role") == "ui":
                client = _Client(self._next_id(), "ui", str(msg.get("name") or "本机页面"), conn, addr)
            elif msg.get("t") == "join" and msg.get("channel") == "stream":
                sock.settimeout(45)
                self._serve_stream(msg, conn, sock)
                return
            elif msg.get("t") == "join":
                client = self._join(msg, conn, addr)
            if client is None:
                conn.close()  # 错误消息已在 _join 内发送
                return
            sock.settimeout(45)
            with self.lock:
                self.clients[client.id] = client
            if client.role == "ui":
                conn.send_json(dict(self._state_payload(), t="hello-ack", id=client.id))
            else:
                conn.send_json({"t": "joined", "id": client.id, "host": self.host_name,
                                "token": client.stream_token,
                                "allowControl": self.allow_control})
            self._broadcast_state()
            self._read_loop(client)
        except (ConnectionError, OSError, ValueError, TimeoutError):
            pass
        finally:
            if client is not None:
                with self.lock:
                    self.clients.pop(client.id, None)
                    stream_conn = client.stream_conn
                    client.stream_conn = None
                if stream_conn is not None:
                    stream_conn.alive = False
                    try:
                        stream_conn.sock.close()
                    except OSError:
                        pass
            conn.alive = False
            try:
                sock.close()
            except OSError:
                pass

    def _join(self, msg: dict, conn: WsConn, addr: str) -> _Client | None:
        now = time.time()
        attempts = [t for t in self.join_attempts.get(addr, []) if now - t < 60]
        if len(attempts) >= 6:
            self.join_attempts[addr] = attempts
            conn.send_json({"t": "error", "error": "尝试过于频繁，请稍后再试"})
            return None
        code = str(msg.get("code") or "")
        if not secrets.compare_digest(code, self._code):
            # 只把失败配对计入限频：合法设备掉线重连（浮层 3 秒一次）不该被防猜机制锁死。
            attempts.append(now)
            self.join_attempts[addr] = attempts
            conn.send_json({"t": "error", "error": "配对码不正确"})
            return None
        name = str(msg.get("name") or "手机")[:40]
        role = "ui" if msg.get("role") == "ui" else "phone"
        client = _Client(self._next_id(), role, name, conn, addr)
        client.paired = True
        if role == "phone":
            client.stream_token = secrets.token_hex(16)
        return client

    def _serve_stream(self, msg: dict, conn: WsConn, sock) -> None:
        """手机帧上传通道：凭 join 时拿到的一次性令牌挂到已配对手机上。"""
        token = str(msg.get("token") or "")
        with self.lock:
            target = self.clients.get(str(msg.get("id") or ""))
            ok = (target is not None and target.stream_token
                  and secrets.compare_digest(token, target.stream_token))
            if ok:
                target.stream_conn = conn
        if not ok:
            conn.send_json({"t": "error", "error": "帧通道令牌无效"})
            conn.close()
            return
        conn.send_json({"t": "stream-ready"})
        self._stream_loop(target, conn)

    # ---- 消息循环 ----

    def _read_loop(self, client: _Client) -> None:
        while client.conn.alive:
            try:
                opcode, payload = client.conn.read_frame()
            except TimeoutError:
                # 45 秒无任何帧（含 pong）视为掉线；维护线程每 15 秒 ping。
                raise ConnectionError("ws idle")
            if opcode == 0x2:
                continue  # 二进制帧只走独立的 stream 通道
            elif opcode == 0x1:
                try:
                    msg = json.loads(payload.decode("utf-8"))
                except ValueError:
                    continue
                self._handle_msg(client, msg)

    def _relay_binary(self, source: _Client, payload: bytes) -> None:
        if not payload.startswith(FRAME_MAGIC) or len(payload) < 9:
            return
        with self.lock:
            source.last_frame = payload
            targets = [c for c in self.clients.values()
                       if c.role == "ui" and c.watching == "phone"
                       and (not c.watch_phone_id or c.watch_phone_id == source.id)]
        for c in targets:
            try:
                c.conn.send_binary(payload)
            except OSError:
                c.conn.alive = False

    def _stream_loop(self, client: _Client, conn: WsConn) -> None:
        """手机帧上传通道：只收二进制帧并转发给观看中的本机页面。"""
        idle = 0
        try:
            while conn.alive:
                try:
                    opcode, payload = conn.read_frame()
                except TimeoutError:
                    idle += 1
                    if idle > 2:
                        break
                    conn.ping()
                    continue
                idle = 0
                if opcode == 0x2:
                    self._relay_binary(client, payload)
        except (ConnectionError, OSError, ValueError):
            pass
        finally:
            conn.alive = False
            with self.lock:
                if client.stream_conn is conn:
                    client.stream_conn = None
                    client.streaming = False
            try:
                conn.sock.close()
            except OSError:
                pass
            self._broadcast_state()

    def _handle_msg(self, client: _Client, msg: dict) -> None:
        t = msg.get("t")
        if t == "cast-start" and client.role == "phone":
            w = int(msg.get("w") or 0)
            h = int(msg.get("h") or 0)
            with self.lock:
                client.streaming = True
                client.stream_size = (w, h)
            self._broadcast_state()
        elif t == "cast-stop" and client.role == "phone":
            with self.lock:
                client.streaming = False
            self._broadcast_state()
        elif t == "watch":
            target = msg.get("target")
            with self.lock:
                client.watching = target if target in ("pc", "phone") else None
                client.watch_phone_id = str(msg.get("id") or "") or None
            if client.watching == "pc":
                self._ensure_capture()
            else:
                self._maybe_stop_capture()
            try:
                client.conn.send_json({"t": "watch-ack", "target": client.watching,
                                       "capture": capture_available()})
                if client.watching == "phone":
                    # 手机画面静止时不产新帧：把缓存的最后一帧立即补发给新观看者。
                    with self.lock:
                        cached = [c.last_frame for c in self.clients.values()
                                  if c.role == "phone" and c.last_frame
                                  and (not client.watch_phone_id or c.id == client.watch_phone_id)]
                    for frame in cached:
                        client.conn.send_binary(frame)
            except OSError:
                client.conn.alive = False
        elif t == "allow-control" and client.role == "ui" and not client.paired:
            # 只有本机页面能改「允许操作」开关；远端浮层不得自行提权。
            with self.lock:
                self.allow_control = bool(msg.get("on"))
            self._broadcast_state()
            with self.lock:
                phones = [c for c in self.clients.values() if c.role == "phone"]
            for c in phones:
                try:
                    c.conn.send_json({"t": "allow-control", "on": self.allow_control})
                except OSError:
                    c.conn.alive = False
        elif t == "watching-pc" and client.role == "phone":
            with self.lock:
                self._watching_pc = bool(msg.get("on"))
            if self._watching_pc:
                self._ensure_capture()
            else:
                self._maybe_stop_capture()
            self._broadcast_state()
        elif t == "input":
            self._handle_input(client, msg)
        elif t == "rename" and client.role == "phone":
            with self.lock:
                client.name = str(msg.get("name") or client.name)[:40]
            self._broadcast_state()

    def _handle_input(self, client: _Client, msg: dict) -> None:
        target = msg.get("target")
        now = time.time()
        if now - client.last_input >= 1.0:
            client.last_input = now
            client.input_count = 0
        client.input_count += 1
        if client.input_count > INPUT_RATE_LIMIT:
            return
        if target == "phone" and client.role == "ui":
            phone_id = msg.get("id")
            with self.lock:
                phones = [c for c in self.clients.values() if c.role == "phone"
                          and (not phone_id or c.id == phone_id)]
            for c in phones:
                try:
                    c.conn.send_json(msg)
                except OSError:
                    c.conn.alive = False
        elif target == "pc" and client.paired:
            # 凭配对码认证的手机控制连接 / 观看浮层可注入（浮层经 adb 转发也是回环，
            # 不能按地址区分）；本机页面 hello/ui 未配对，不允许。
            if not self.allow_control:
                return
            try:
                inject_event(msg)
            except Exception:
                pass

    # ---- 电脑屏幕采集线程 ----

    def _pc_watchers(self) -> list[_Client]:
        with self.lock:
            return [c for c in self.clients.values() if c.watching == "pc"]

    def _pc_needed(self) -> bool:
        with self.lock:
            return self._watching_pc or any(c.watching == "pc" for c in self.clients.values())

    def _ensure_capture(self) -> None:
        with self.lock:
            if self.capture_thread is not None or not capture_available():
                return
            self.capture_stop.clear()
            self._capture_gen += 1
            self.capture_thread = threading.Thread(target=self._capture_loop, daemon=True)
            self.capture_thread.start()
        self._broadcast_state()

    def _maybe_stop_capture(self) -> None:
        with self.lock:
            if self.capture_thread is None:
                return
            if self._pc_needed():
                return
            self.capture_stop.set()
            self.capture_thread = None
        self._broadcast_state()

    def _capture_loop(self) -> None:
        interval = 1.0 / CAPTURE_FPS
        with self.lock:
            gen = self._capture_gen
        prev_raw: bytes | None = None
        last_frame: bytes | None = None
        static_ticks = 0
        while not self.capture_stop.is_set():
            started = time.time()
            watchers = self._pc_watchers()
            with self.lock:
                phones = [c for c in self.clients.values()
                          if c.role == "phone" and c.stream_conn is not None] \
                    if self._watching_pc else []
            if not watchers and not phones:
                break
            try:
                jpeg, w, h, raw = grab_jpeg()
            except Exception:
                time.sleep(0.5)
                continue
            frame = None
            if prev_raw is None or raw != prev_raw:
                prev_raw = raw
                static_ticks = 0
                frame = pack_frame(jpeg, w, h)
                last_frame = frame
                with self.lock:
                    self._last_pc_frame = frame
            else:
                static_ticks += 1
                # 画面静止：跳过发送省带宽；每秒仍补发一帧兜底（新观看者立即可见）。
                if static_ticks >= CAPTURE_FPS and last_frame is not None:
                    frame = last_frame
                    static_ticks = 0
            if frame is not None:
                for c in watchers:
                    try:
                        c.conn.send_binary(frame)
                    except OSError:
                        c.conn.alive = False
                for c in phones:
                    try:
                        c.stream_conn.send_binary(frame)
                    except (OSError, AttributeError):
                        pass
            elapsed = time.time() - started
            self.capture_stop.wait(max(0.005, interval - elapsed))
        with self.lock:
            if self._capture_gen == gen:
                self.capture_thread = None
        self._broadcast_state()

    # ---- 维护：心跳与死连接清理 ----

    def _maintenance(self) -> None:
        while True:
            time.sleep(15)
            with self.lock:
                clients = list(self.clients.values())
            for c in clients:
                try:
                    c.conn.ping()
                except OSError:
                    c.conn.alive = False
                if c.stream_conn is not None:
                    try:
                        c.stream_conn.ping()
                    except OSError:
                        c.stream_conn.alive = False


# ---------------- 进程级单例 ----------------

_HUB: CastHub | None = None
_HUB_LOCK = threading.Lock()


def get_hub(code_file: Path, host_name: str = "") -> CastHub:
    global _HUB
    with _HUB_LOCK:
        if _HUB is None:
            _HUB = CastHub(code_file, host_name)
        return _HUB


def is_upgrade(headers) -> bool:
    return "websocket" in (headers.get("Upgrade") or "").lower()


def is_loopback(addr: str) -> bool:
    return addr in ("127.0.0.1", "::1", "::ffff:127.0.0.1")
