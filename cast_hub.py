#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""人生日历 · 投屏枢纽（PC 侧，纯标准库 + 可选 Pillow）

手机与电脑互相投屏、互相操作的中继与宿主：
  - WebSocket 服务（RFC6455，标准库实现）挂在既有 HTTP 服务上：
      本机页面  ws://127.0.0.1:<主端口>/api/cast/hub   （回环 + Origin 校验）
      手机设备  ws://<局域网IP>:8766/api/cast/hub      （6 位配对码鉴权）
  - 电脑屏幕采集：Pillow ImageGrab（无 Pillow 时投屏电脑不可用，面板如实提示）。
  - 电脑输入注入：ctypes SendInput（凭配对码连接的手机即可操作，无需额外确认开关）。
  - 手机屏幕帧（JPEG 二进制）经枢纽转发给观看中的本机页面；
    本机页面的鼠标/键盘事件经枢纽转发给手机（安卓无障碍服务执行）。

二进制帧格式：b'LCF1' + u16 宽 + u16 高 + JPEG 字节（屏幕/摄像头）；
b'LCTX' + 8字节hex id + u32be seq + 分片（文件互传）；b'LCA1' 手机麦克风 PCM；
b'LCA2' PC 声音 PCM。控制消息一律 JSON 文本帧，字段 t 为消息类型。

serve.py 与 desktop/main.py 共用本模块；CastHub 每进程一个实例。
"""

from __future__ import annotations

import array
import base64
import ctypes
import hashlib
import io
import json
import os
import re
import secrets
import socket
import struct
import threading
import time
from collections import deque
from pathlib import Path

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
FRAME_MAGIC = b"LCF1"
MAX_FRAME_BYTES = 8 * 1024 * 1024
# 1920：手机浮层捏合放大 / 1:1 查看时小字仍清晰（1280 在 2K 屏上放大即糊）；
# 静止画面跳发 + 帧 latest-wins，带宽只在画面变化时增加。
# GDI StretchBlt 优先整数倍降采样直出（2880→1440、3840→1920，高 DPI 下即逻辑像素无损），
# 非整数倍才 HALFTONE 面积平均到 ≤1920 宽。
CAPTURE_MAX_WIDTH = 1920
CAPTURE_FPS = 20
CAPTURE_QUALITY = 70
INPUT_RATE_LIMIT = 400  # 每秒最多注入事件数，防失控 flooding
CLIP_MAX_CHARS = 256 * 1024      # clip-set 超长截断
CHUNK_MAX_BYTES = 512 * 1024     # LCTX 单分片上限
FILE_DIR_NAME = "人生日历互传"
AUDIO_SAMPLE_RATE = 48000        # LCA2：48kHz 立体声 Int16LE
AUDIO_CHANNELS = 2
AUDIO_BLOCK_BYTES = AUDIO_SAMPLE_RATE * AUDIO_CHANNELS * 2 * 40 // 1000  # ~40ms/块
EVENT_LOG_MAX = 300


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


def ws_encode_client(payload: bytes, opcode: int = 0x1) -> bytes:
    """客户端 → 服务端：RFC6455 要求掩码。电脑主动拨号手机配对端点时用。"""
    head = bytearray([0x80 | opcode])
    n = len(payload)
    if n < 126:
        head.append(0x80 | n)
    elif n < 65536:
        head.append(0x80 | 126)
        head.extend(struct.pack(">H", n))
    else:
        head.append(0x80 | 127)
        head.extend(struct.pack(">Q", n))
    mask = os.urandom(4)
    if n:
        m = (mask * (n // 4 + 1))[:n]
        payload = (int.from_bytes(payload, "little")
                   ^ int.from_bytes(m, "little")).to_bytes(n, "little")
    return bytes(head) + mask + payload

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
            if not masked:
                raise ConnectionError("ws client frame unmasked")  # RFC6455：客户端帧必须掩码
            mask = self._read_exact(4)
            payload = self._read_exact(length) if length else b""
            if masked:
                # 手机→枢纽每帧都要解掩码（20fps×百KB 级）：把 4 字节掩码平铺成
                # 等长掩码流后一次大整数异或，C 层完成，免逐字节 Python 循环。
                m = (mask * (length // 4 + 1))[:length]
                payload = (int.from_bytes(payload, "little")
                           ^ int.from_bytes(m, "little")).to_bytes(length, "little")
            if opcode == 0x8:  # close
                if not fin or length == 1:
                    raise ConnectionError("ws bad close frame")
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
                if frag_op is not None:
                    raise ConnectionError("ws interleaved data frame")
                if fin:
                    return opcode, payload
                frag_op = opcode
                fragments = bytearray(payload)
            elif opcode == 0x0 and frag_op is not None:
                fragments.extend(payload)
                if len(fragments) > MAX_FRAME_BYTES:
                    raise ConnectionError("ws fragments too large")  # 分片累计同样设限，防内存耗尽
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


# ---------------- 剪贴板（ctypes user32/kernel32，CF_UNICODETEXT） ----------------

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002


def _clip_api():
    u = ctypes.windll.user32
    k = ctypes.windll.kernel32
    u.OpenClipboard.argtypes = [ctypes.c_void_p]
    u.GetClipboardData.argtypes = [ctypes.c_uint]
    u.GetClipboardData.restype = ctypes.c_void_p
    u.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
    u.SetClipboardData.restype = ctypes.c_void_p
    k.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
    k.GlobalAlloc.restype = ctypes.c_void_p
    k.GlobalLock.argtypes = [ctypes.c_void_p]
    k.GlobalLock.restype = ctypes.c_void_p
    k.GlobalUnlock.argtypes = [ctypes.c_void_p]
    k.GlobalFree.argtypes = [ctypes.c_void_p]
    k.GlobalFree.restype = ctypes.c_void_p
    return u, k


def clip_read() -> str | None:
    """读系统剪贴板文本；被占用/不可用时返回 None（调用方跳过本轮，不崩）。"""
    try:
        u, k = _clip_api()
    except Exception:
        return None
    for _ in range(3):
        if u.OpenClipboard(None):
            break
        time.sleep(0.03)   # 其他进程短暂持有剪贴板：退避重试
    else:
        return None
    try:
        handle = u.GetClipboardData(CF_UNICODETEXT)
        if not handle:
            return None
        ptr = k.GlobalLock(handle)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            k.GlobalUnlock(handle)
    except Exception:
        return None
    finally:
        u.CloseClipboard()


def clip_write(text: str) -> bool:
    """写系统剪贴板（CF_UNICODETEXT）。成功后内存归系统所有，不得再释放。"""
    try:
        u, k = _clip_api()
    except Exception:
        return False
    data = text.encode("utf-16-le") + b"\x00\x00"
    for _ in range(3):
        if u.OpenClipboard(None):
            break
        time.sleep(0.03)
    else:
        return False
    try:
        handle = k.GlobalAlloc(GMEM_MOVEABLE, len(data))
        if not handle:
            return False
        ptr = k.GlobalLock(handle)
        if not ptr:
            k.GlobalFree(handle)
            return False
        ctypes.memmove(ptr, data, len(data))
        k.GlobalUnlock(handle)
        u.EmptyClipboard()
        if not u.SetClipboardData(CF_UNICODETEXT, handle):
            k.GlobalFree(handle)   # 失败时所有权仍在我方，必须释放
            return False
        return True
    except Exception:
        return False
    finally:
        u.CloseClipboard()


# ---------------- WASAPI 环回采集（ctypes COM，标准库） ----------------

class _GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_ulong), ("Data2", ctypes.c_ushort),
                ("Data3", ctypes.c_ushort), ("Data4", ctypes.c_ubyte * 8)]


def _guid(s: str) -> _GUID:
    b = bytes.fromhex(s.replace("-", ""))
    d1, d2, d3 = struct.unpack(">IHH", b[:8])   # 字符串是大端表示，字段按本机小端存储
    return _GUID(d1, d2, d3, (ctypes.c_ubyte * 8)(*b[8:]))


class _WAVEFORMATEX(ctypes.Structure):
    _fields_ = [("wFormatTag", ctypes.c_ushort), ("nChannels", ctypes.c_ushort),
                ("nSamplesPerSec", ctypes.c_ulong), ("nAvgBytesPerSec", ctypes.c_ulong),
                ("nBlockAlign", ctypes.c_ushort), ("wBitsPerSample", ctypes.c_ushort),
                ("cbSize", ctypes.c_ushort)]


def _com_call(ptr, index: int, restype, argtypes, *args):
    """按 vtable 槽位调用 COM 接口方法（this 指针显式传入）。"""
    vtbl = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))[0]
    fn = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(
        ctypes.cast(vtbl, ctypes.POINTER(ctypes.c_void_p))[index])
    return fn(ptr, *args)


_IID_IMMDeviceEnumerator = _guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
_CLSID_MMDeviceEnumerator = _guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
_IID_IAudioClient = _guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")
_IID_IAudioCaptureClient = _guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")
_AUDCLNT_SHAREMODE_SHARED = 0
_AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000
_AUDCLNT_BUFFERFLAGS_SILENT = 0x2


def _wasapi_loopback(emit, stop: threading.Event, deadline: float) -> None:
    """采集默认渲染端点环回，按 ~40ms 块 emit PCM（LCA2 载荷）。

    COM 在本线程内初始化/释放；失败抛异常由调用方如实记录。
    stop 置位或到达 deadline（time.monotonic 基准）即退出并释放全部接口。
    """
    ole32 = ctypes.windll.ole32
    hr = ole32.CoInitializeEx(None, 0x2)   # COINIT_APARTMENTTHREADED，每线程一次
    if hr < 0:
        raise OSError("CoInitializeEx 失败 hr=0x%08X" % (hr & 0xFFFFFFFF))
    enum = client = capture = None
    started = False
    try:
        p = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(_CLSID_MMDeviceEnumerator), None,
                                    0x17, ctypes.byref(_IID_IMMDeviceEnumerator),
                                    ctypes.byref(p))
        if hr < 0:
            raise OSError("CoCreateInstance(MMDeviceEnumerator) hr=0x%08X" % (hr & 0xFFFFFFFF))
        enum = p.value
        dev = ctypes.c_void_p()
        # IMMDeviceEnumerator::GetDefaultAudioEndpoint(eRender=0, eConsole=0) — vtable #4
        hr = _com_call(enum, 4, ctypes.c_long,
                       [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)],
                       0, 0, ctypes.byref(dev))
        if hr < 0:
            raise OSError("无默认渲染端点 hr=0x%08X" % (hr & 0xFFFFFFFF))
        try:
            pc = ctypes.c_void_p()
            # IMMDevice::Activate — vtable #3
            hr = _com_call(dev.value, 3, ctypes.c_long,
                           [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p,
                            ctypes.POINTER(ctypes.c_void_p)],
                           ctypes.byref(_IID_IAudioClient), 0x17, None, ctypes.byref(pc))
            if hr < 0:
                raise OSError("Activate(IAudioClient) hr=0x%08X" % (hr & 0xFFFFFFFF))
            client = pc.value
        finally:
            _com_call(dev.value, 2, ctypes.c_ulong, [])   # Release
        # 固定请求 48kHz 立体声 Int16；共享模式环回通常与系统混音格式一致，
        # 不一致时 Initialize 失败 → 上层记录错误，页面走 getDisplayMedia 兜底。
        fmt = _WAVEFORMATEX(1, AUDIO_CHANNELS, AUDIO_SAMPLE_RATE,
                            AUDIO_SAMPLE_RATE * AUDIO_CHANNELS * 2, AUDIO_CHANNELS * 2, 16, 0)
        # IAudioClient::Initialize — vtable #3；缓冲 200ms（100ns 单位）
        hr = _com_call(client, 3, ctypes.c_long,
                       [ctypes.c_int, ctypes.c_ulong, ctypes.c_longlong, ctypes.c_longlong,
                        ctypes.POINTER(_WAVEFORMATEX), ctypes.c_void_p],
                       _AUDCLNT_SHAREMODE_SHARED, _AUDCLNT_STREAMFLAGS_LOOPBACK,
                       2000000, 0, ctypes.byref(fmt), None)
        if hr < 0:
            raise OSError("IAudioClient.Initialize(loopback 48k/立体声/16bit) hr=0x%08X"
                          % (hr & 0xFFFFFFFF))
        psvc = ctypes.c_void_p()
        # IAudioClient::GetService — vtable #14
        hr = _com_call(client, 14, ctypes.c_long,
                       [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)],
                       ctypes.byref(_IID_IAudioCaptureClient), ctypes.byref(psvc))
        if hr < 0:
            raise OSError("GetService(IAudioCaptureClient) hr=0x%08X" % (hr & 0xFFFFFFFF))
        capture = psvc.value
        # IAudioClient::Start — vtable #10
        hr = _com_call(client, 10, ctypes.c_long, [])
        if hr < 0:
            raise OSError("IAudioClient.Start hr=0x%08X" % (hr & 0xFFFFFFFF))
        started = True
        buf = bytearray()
        while not stop.is_set() and time.monotonic() < deadline:
            frames = ctypes.c_uint32()
            # IAudioCaptureClient::GetNextPacketSize — vtable #5
            hr = _com_call(capture, 5, ctypes.c_long,
                           [ctypes.POINTER(ctypes.c_uint32)], ctypes.byref(frames))
            if hr < 0:
                raise OSError("GetNextPacketSize hr=0x%08X" % (hr & 0xFFFFFFFF))
            if frames.value == 0:
                stop.wait(0.01)
                continue
            data = ctypes.c_void_p()
            got = ctypes.c_uint32()
            flags = ctypes.c_uint32()
            # IAudioCaptureClient::GetBuffer — vtable #3
            hr = _com_call(capture, 3, ctypes.c_long,
                           [ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint32),
                            ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p, ctypes.c_void_p],
                           ctypes.byref(data), ctypes.byref(got), ctypes.byref(flags), None, None)
            if hr < 0:
                raise OSError("GetBuffer hr=0x%08X" % (hr & 0xFFFFFFFF))
            nbytes = got.value * AUDIO_CHANNELS * 2
            if flags.value & _AUDCLNT_BUFFERFLAGS_SILENT:
                buf.extend(b"\x00" * nbytes)
            elif data.value and nbytes:
                buf.extend(ctypes.string_at(data.value, nbytes))
            # IAudioCaptureClient::ReleaseBuffer — vtable #4
            _com_call(capture, 4, ctypes.c_long, [ctypes.c_uint32], got.value)
            while len(buf) >= AUDIO_BLOCK_BYTES:
                emit(bytes(buf[:AUDIO_BLOCK_BYTES]))
                del buf[:AUDIO_BLOCK_BYTES]
    finally:
        if capture:
            _com_call(capture, 2, ctypes.c_ulong, [])
        if client:
            if started:
                _com_call(client, 11, ctypes.c_long, [])   # Stop
            _com_call(client, 2, ctypes.c_ulong, [])
        if enum:
            _com_call(enum, 2, ctypes.c_ulong, [])
        ole32.CoUninitialize()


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
    1: (0x0020, 0x0040),   # middle
    2: (0x0008, 0x0010),   # right
}

_EXTENDED_VKS = frozenset((0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,
                           0x2D, 0x2E, 0x5B, 0x5C, 0x6F, 0x90))


def inject_event(ev: dict) -> None:
    """执行一条来自配对手机的输入事件（坐标为 0..1 归一化，主屏）。"""
    kind = ev.get("kind")
    if kind == "move":
        x = min(max(float(ev.get("x", 0)), 0.0), 1.0)
        y = min(max(float(ev.get("y", 0)), 0.0), 1.0)
        _send_input(_mouse(0x0001 | 0x8000, int(x * 65535), int(y * 65535)))
    elif kind == "move-rel":
        # 相对像素位移（页面已乘灵敏度）；钳幅防失控注入
        dx = max(-4096, min(4096, int(ev.get("dx", 0))))
        dy = max(-4096, min(4096, int(ev.get("dy", 0))))
        _send_input(_mouse(0x0001, dx=dx, dy=dy))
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
        # 双指横滑只带 dx：dy=0 时不再注入空 VSCROLL（部分应用把 0 滚轮当事件处理）。
        delta = int(ev.get("dy", 0))
        if delta:
            _send_input(_mouse(0x0800, data=delta))
        if ev.get("dx"):
            _send_input(_mouse(0x1000, data=int(ev["dx"])))  # HWHEEL
    elif kind == "key":
        vk = int(ev.get("vk", 0))
        if 0 < vk < 256:
            flags = 0 if ev.get("down", True) else 0x0002
            extended = 0x0001 if vk in _EXTENDED_VKS else 0
            _send_input(_key(vk=vk, flags=flags | extended))
    elif kind == "combo":
        # 组合键：按序按下全部 vk，再逆序抬起（Ctrl+Shift+Esc 之类）
        vks = []
        for v in (ev.get("vks") or [])[:8]:
            try:
                v = int(v)
            except (TypeError, ValueError):
                continue
            if 0 < v < 256:
                vks.append(v)
        if vks:
            inputs = [_key(vk=v, flags=0x0001 if v in _EXTENDED_VKS else 0) for v in vks]
            inputs += [_key(vk=v, flags=0x0002 | (0x0001 if v in _EXTENDED_VKS else 0))
                       for v in reversed(vks)]
            _send_input(*inputs)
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


# ---------------- 电源：远程会话期间防息屏/休眠 ----------------

_ES_CONTINUOUS = 0x80000000
_ES_SYSTEM_REQUIRED = 0x00000001
_ES_DISPLAY_REQUIRED = 0x00000002


def keep_awake(on: bool) -> None:
    """投屏/被远程操作期间阻止系统息屏与自动休眠；会话结束恢复电源策略。

    在采集线程上调用：ES_CONTINUOUS 请求按线程记账，线程退出时系统自动撤销，
    异常退出也不会把电脑永久留在不休眠状态。DISPLAY_REQUIRED 同时能把已息屏
    的显示器重新点亮（未锁屏时手机立即恢复实时画面）。
    """
    try:
        flags = _ES_CONTINUOUS
        if on:
            flags |= _ES_SYSTEM_REQUIRED | _ES_DISPLAY_REQUIRED
        ctypes.windll.kernel32.SetThreadExecutionState(flags)
    except Exception:
        pass


def wake_display() -> None:
    """输入注入前重置空闲计时器：纯操作（无观看）时也不让电脑睡着。"""
    try:
        ctypes.windll.kernel32.SetThreadExecutionState(
            _ES_SYSTEM_REQUIRED | _ES_DISPLAY_REQUIRED)
    except Exception:
        pass


# ---------------- 屏幕采集（GDI 持久 DIB + Pillow 缩放/编码） ----------------

def capture_available() -> bool:
    try:
        from PIL import Image  # noqa: F401
        return os.name == "nt"
    except Exception:
        return False


class _BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", ctypes.c_uint32), ("biWidth", ctypes.c_long),
                ("biHeight", ctypes.c_long), ("biPlanes", ctypes.c_uint16),
                ("biBitCount", ctypes.c_uint16), ("biCompression", ctypes.c_uint32),
                ("biSizeImage", ctypes.c_uint32), ("biXPelsPerMeter", ctypes.c_long),
                ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", ctypes.c_uint32),
                ("biClrImportant", ctypes.c_uint32)]


class _POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class _CURSORINFO(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_uint32), ("flags", ctypes.c_uint32),
                ("hCursor", ctypes.c_void_p), ("ptScreenPos", _POINT)]


_SRCCOPY = 0x00CC0020
_CURSOR_SHOWING = 0x1
_DI_NORMAL = 0x0003


class _GdiScreen:
    """持久 GDI 采集：StretchBlt 直出目标尺寸 DIB（含鼠标光标），零拷贝交 Pillow 编码。

    旧路径 ImageGrab 全分辨率 + 双三次缩放 + 4:4:4 JPEG ≈ 200ms/帧（~5fps）；
    这里 GDI 侧一步缩到 ≤1920 宽 + 4:2:0 JPEG ≈ 45ms/帧（~20fps），且带光标
    （ImageGrab 不含光标，远程操作看不到指针）。DC/DIB 复用，分辨率变化才重建。
    整数倍缩放用 COLORONCOLOR（200% DPI 下即逻辑像素网格，无损且最快），
    非整数倍用 HALFTONE（面积平均，文字不糊）。GDI 失败回退 ImageGrab。
    每个采集会话独占一个实例（DPI 感知按线程生效），close() 释放全部 GDI 句柄。
    """

    def __init__(self):
        from PIL import Image
        self._Image = Image
        self._u = ctypes.windll.user32
        self._g = ctypes.windll.gdi32
        self._hdc = self._mem = self._dib = None
        self._buf = None
        self._sw = self._sh = 0   # 屏幕物理尺寸
        self._w = self._h = 0     # DIB（输出）尺寸
        self._gdi_ok = True
        self._bind()

    def _bind(self):
        u, g = self._u, self._g
        try:
            u.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
            u.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
            # PER_MONITOR_AWARE_V2：按物理像素采主屏，与 Pillow 内部一致（不改全局进程 awareness）
            u.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
        except Exception:
            pass
        g.CreateDCW.restype = ctypes.c_void_p
        g.CreateDCW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p,
                                ctypes.c_wchar_p, ctypes.c_void_p]
        g.CreateCompatibleDC.restype = ctypes.c_void_p
        g.CreateCompatibleDC.argtypes = [ctypes.c_void_p]
        g.CreateDIBSection.restype = ctypes.c_void_p
        g.CreateDIBSection.argtypes = [ctypes.c_void_p, ctypes.POINTER(_BITMAPINFOHEADER),
                                       ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p),
                                       ctypes.c_void_p, ctypes.c_uint]
        g.SelectObject.restype = ctypes.c_void_p
        g.SelectObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        g.StretchBlt.restype = ctypes.c_int
        g.StretchBlt.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_int, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_int, ctypes.c_int, ctypes.c_uint]
        g.SetStretchBltMode.argtypes = [ctypes.c_void_p, ctypes.c_int]
        g.SetBrushOrgEx.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_void_p]
        g.DeleteObject.argtypes = [ctypes.c_void_p]
        g.DeleteDC.argtypes = [ctypes.c_void_p]
        u.GetCursorInfo.argtypes = [ctypes.POINTER(_CURSORINFO)]
        u.DrawIconEx.restype = ctypes.c_int
        u.DrawIconEx.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                 ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint]

    def _release(self):
        if self._dib:
            self._g.DeleteObject(self._dib)
        if self._mem:
            self._g.DeleteDC(self._mem)
        if self._hdc:
            self._g.DeleteDC(self._hdc)
        self._dib = self._mem = self._hdc = None
        self._buf = None
        self._sw = self._sh = self._w = self._h = 0

    def _ensure(self, w, h):
        if self._dib and w == self._sw and h == self._sh:
            return
        self._release()
        g = self._g
        if w <= CAPTURE_MAX_WIDTH:
            tw, th = w, h
        else:
            f = -(-w // CAPTURE_MAX_WIDTH)   # ceil：保证输出宽 ≤1920
            if w % f == 0 and h % f == 0:
                tw, th = w // f, h // f      # 整数倍：COLORONCOLOR 抽点无损且最快
            else:
                tw = CAPTURE_MAX_WIDTH
                th = max(1, round(h * tw / w))
        self._hdc = g.CreateDCW("DISPLAY", None, None, None)
        self._mem = g.CreateCompatibleDC(self._hdc)
        bmi = _BITMAPINFOHEADER()
        bmi.biSize = ctypes.sizeof(bmi)
        bmi.biWidth = tw
        bmi.biHeight = -th         # 负高度：自顶向下，行序与 Pillow 一致
        bmi.biPlanes = 1
        bmi.biBitCount = 32
        bmi.biCompression = 0      # BI_RGB
        bits = ctypes.c_void_p()
        self._dib = g.CreateDIBSection(self._mem, ctypes.byref(bmi), 0,
                                       ctypes.byref(bits), None, 0)
        if not self._dib or not bits.value:
            raise OSError("CreateDIBSection 失败")
        g.SelectObject(self._mem, self._dib)
        # 整数倍：COLORONCOLOR(3) 抽点最快；非整数：HALFTONE(4) 面积平均防文字发糊。
        mode = 3 if (w % tw == 0 and h % th == 0) else 4
        g.SetStretchBltMode(self._mem, mode)
        if mode == 4:
            g.SetBrushOrgEx(self._mem, 0, 0, None)
        self._buf = (ctypes.c_char * (tw * th * 4)).from_address(bits.value)
        self._sw, self._sh = w, h
        self._w, self._h = tw, th

    def _draw_cursor(self):
        ci = _CURSORINFO()
        ci.cbSize = ctypes.sizeof(ci)
        if not self._u.GetCursorInfo(ctypes.byref(ci)):
            return
        if ci.flags == _CURSOR_SHOWING and ci.hCursor:
            cx = ci.ptScreenPos.x * self._w // self._sw
            cy = ci.ptScreenPos.y * self._h // self._sh
            self._u.DrawIconEx(self._mem, cx, cy, ci.hCursor, 0, 0, 0, None, _DI_NORMAL)

    def grab(self) -> tuple[bytes, int, int, bytes]:
        """返回 (JPEG, 宽, 高, 原始BGRA像素)：像素供静止画面判定，免二次采集。"""
        Image = self._Image
        img = None
        raw = None
        if self._gdi_ok:
            try:
                w = self._u.GetSystemMetrics(0)
                h = self._u.GetSystemMetrics(1)
                if w > 0 and h > 0:
                    self._ensure(w, h)
                    if self._g.StretchBlt(self._mem, 0, 0, self._w, self._h,
                                          self._hdc, 0, 0, w, h, _SRCCOPY):
                        self._draw_cursor()
                        img = Image.frombuffer("RGB", (self._w, self._h), self._buf,
                                               "raw", "BGRX", 0, 1)
                        raw = self._buf.raw   # 含光标：指针移动也产帧
                    # 本帧失败（锁屏/UAC 安全桌面）：回退 ImageGrab 再试
            except Exception:
                self._gdi_ok = False   # GDI 不可用：本会话永久回退 ImageGrab
                img = None
        if img is None:
            from PIL import ImageGrab
            img = ImageGrab.grab().convert("RGB")
            if img.width > CAPTURE_MAX_WIDTH:
                img = img.reduce(-(-img.width // CAPTURE_MAX_WIDTH))
            raw = img.tobytes()
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=CAPTURE_QUALITY, subsampling=2)
        return buf.getvalue(), img.width, img.height, raw

    def close(self):
        self._release()


def pack_frame(jpeg: bytes, w: int, h: int) -> bytes:
    return FRAME_MAGIC + struct.pack(">HH", w, h) + jpeg


_RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL",
                   *("COM%d" % i for i in range(1, 10)),
                   *("LPT%d" % i for i in range(1, 10))}


def _sanitize_filename(name: str) -> str:
    """去路径分隔符/控制字符/Windows 非法字符，防穿越与非法文件名。"""
    name = str(name or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = re.sub(r'[\x00-\x1f<>:"/\\|?*]', "", name).strip().rstrip(".")
    name = name[:120] or "文件"
    if name.split(".")[0].upper() in _RESERVED_NAMES:
        name = "_" + name
    return name


def _unique_path(directory: Path, name: str) -> Path:
    """重名加 (n)：_finish_pc 原子改名前的最后兜底。"""
    p = directory / name
    if not p.exists():
        return p
    stem, dot, suffix = name.rpartition(".")
    if not dot or not stem:
        stem, suffix = name, ""
    else:
        suffix = "." + suffix
    for n in range(2, 1000):
        p = directory / ("%s(%d)%s" % (stem, n, suffix))
        if not p.exists():
            return p
    return directory / ("%s(%d)%s" % (stem, int(time.time()), suffix))


# ---------------- 枢纽 ----------------

class _Client:
    def __init__(self, cid: str, role: str, name: str, conn: WsConn, addr: str):
        self.id = cid
        self.role = role          # 'ui'（本机页面）| 'phone'（配对手机）
        self.name = name
        self.conn = conn          # ui：页面连接；phone：控制连接
        self.addr = addr
        self.paired = False       # 凭配对码 join（手机控制连接 / 手机观看浮层）
        self.native = False       # 安卓 CastService 原生连接（join 带 native:true）；
                                  # 页面直连/浮层不带。文件/RPC 优先路由到原生连接。
        self.watching: str | None = None   # 'pc' | 'phone'（仅 ui）
        self.watch_phone_id: str | None = None
        self.stream_conn: WsConn | None = None  # phone：帧上传连接
        self.stream_token = ""
        self.streaming = False
        self.stream_size = (0, 0)
        self.last_frame: bytes | None = None  # 最近一帧：新订阅者立即补发，静态画面不黑屏
        self.video_out: bytes | None = None   # 待发给此观看者的最新视频帧（旧帧直接丢弃）
        self.wants_pc_push = False  # 「投给手机」意图持有者：按连接记账，断连即撤销，不再单布尔全局共享
        self.last_input = 0.0
        self.input_count = 0
        self.caps: dict = {}               # phone-caps 上报的能力开关
        self.source = "screen"             # 'screen' | 'camera'（streaming 时有效）
        self.audio: str | None = None      # 'phone-mic'（ui）| 'pc-sound'（phone/ui）


class CastHub:
    def __init__(self, code_file: Path, host_name: str = ""):
        self.code_file = code_file
        self.host_name = host_name or "电脑"
        self.lock = threading.RLock()
        self.clients: dict[str, _Client] = {}
        self.capture_thread: threading.Thread | None = None
        self.capture_stop: threading.Event | None = None  # 每代独立 Event：只 set 不 clear，旧线程不会被新代复活
        self.join_attempts: dict[str, list[float]] = {}
        # _watching_pc 不再是字段：由 wants_pc_push 持有者聚合（_watching_pc_on），断连自动撤销
        self._code = self._load_code()
        self.lan_port = 8766      # 实际局域网监听端口（info_payload 刷新）；拨号回连地址用它，不再硬编码
        self._seq = 0
        # 采集线程代数已废：句柄清理用 `is thread` 身份判定，stop Event 每代独立
        self._last_pc_frame: bytes | None = None
        # ---- 互联 v2：剪贴板 / 文件互传 / RPC / 事件 / 音频 ----
        self.clip_sync = False
        self.clip_thread: threading.Thread | None = None
        self.clip_stop: threading.Event | None = None   # 每代独立 Event，同 capture
        self.last_clip: dict | None = None
        self._clip_own_write = False  # 枢纽刚写过剪贴板：轮询跳过一轮防回声
        self.recv_dir = Path.home() / "Downloads" / FILE_DIR_NAME
        self.transfers: dict[str, dict] = {}
        self.rpc_pending: dict[str, tuple] = {}  # req -> (ui, phone)：校验结果来源，phone 断连回失败
        self.events: deque = deque(maxlen=EVENT_LOG_MAX)
        self.audio_thread: threading.Thread | None = None
        self.audio_stop: threading.Event | None = None  # 每代独立 Event，同 capture
        self.audio_error = ""        # 最近一次环回采集失败原因（selftest/面板如实展示）
        self._video_cond = threading.Condition()
        self._video_pending: set = set()
        threading.Thread(target=self._video_pump, daemon=True).start()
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
        self.lan_port = lan_port
        if not loopback:
            return {"ok": True, "serve": True, "cast": True}
        with self.lock:
            clients = [self._client_state(c) for c in self.clients.values()]
            clip_sync = self.clip_sync
        return {"ok": True, "cast": True, "code": self._code, "port": lan_port,
                "lan": lan, "host": self.host_name,
                "capture": capture_available(), "clipSync": clip_sync, "clients": clients}

    def _client_state(self, c: _Client) -> dict:
        return {"id": c.id, "role": c.role, "name": c.name,
                "streaming": c.streaming, "watching": c.watching,
                "size": list(c.stream_size) if c.streaming else None,
                "caps": dict(c.caps), "source": c.source, "native": c.native}

    def _state_payload(self) -> dict:
        with self.lock:
            return {"t": "state",
                    "capture": capture_available(),
                    "pcStreaming": self.capture_thread is not None,
                    "watchingPc": self._watching_pc_on(),
                    "clipSync": self.clip_sync,
                    "audioPc": self.audio_thread is not None,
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

    def _watching_pc_on(self) -> bool:
        """「投给手机」意图 = 任一在线连接持有 wants_pc_push（调用方持锁或自行加锁）。"""
        return any(c.wants_pc_push for c in self.clients.values())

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
                                "token": client.stream_token})
                with self.lock:
                    push_on = client.native and self._watching_pc_on()
                if push_on:
                    # 晚连接/重连的原生手机补发投屏意图，浮层照常自动弹出。
                    conn.send_json({"t": "watching-pc", "on": True})
            # 新连接补发：最近剪贴板；ui 另补事件背 log 与剪贴板开关状态
            with self.lock:
                last_clip = dict(self.last_clip) if self.last_clip else None
                backlog = list(self.events) if client.role == "ui" else None
                clip_on = self.clip_sync
                mic_on = any(c.role == "ui" and c.audio == "phone-mic"
                             for c in self.clients.values())
            if last_clip is not None:
                conn.send_json(dict(last_clip, t="clip"))
            if client.role == "ui":
                conn.send_json({"t": "events", "items": backlog})
                conn.send_json({"t": "clip-sync", "on": clip_on})
            elif mic_on:
                conn.send_json({"t": "audio-req", "on": True})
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
                self._cancel_transfers(client)
                # 意图按连接记账：断连即失去 wants_pc_push（含浮层被系统杀死的场景）；
                # 原生手机全部离线时清掉所有持有者的意图，防面板卡推送态、电脑永久采屏。
                with self.lock:
                    if not any(c.role == "phone" and c.native
                               for c in self.clients.values()):
                        for c in self.clients.values():
                            c.wants_pc_push = False
                self._maybe_stop_capture()
                self._broadcast_state()
                self._maybe_stop_audio()
                if client.role == "ui" and client.audio == "phone-mic":
                    with self.lock:
                        want = any(c.role == "ui" and c.audio == "phone-mic"
                                   for c in self.clients.values())
                        phones = [c for c in self.clients.values() if c.role == "phone"]
                    if not want:
                        for c in phones:
                            try:
                                c.conn.send_json({"t": "audio-req", "on": False})
                            except OSError:
                                c.conn.alive = False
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
        # compare_digest 对非 ASCII str 抛 TypeError（全角数字/中文输入），先按 ASCII 折叠再比。
        if not secrets.compare_digest(code.encode("ascii", "ignore"), self._code.encode("ascii")):
            # 只把失败配对计入限频：合法设备掉线重连（浮层 3 秒一次）不该被防猜机制锁死。
            attempts.append(now)
            self.join_attempts[addr] = attempts
            conn.send_json({"t": "error", "error": "配对码不正确"})
            return None
        name = str(msg.get("name") or "手机")[:40]
        role = "ui" if msg.get("role") == "ui" else "phone"
        client = _Client(self._next_id(), role, name, conn, addr)
        client.paired = True
        client.native = bool(msg.get("native"))
        if role == "phone":
            client.stream_token = secrets.token_hex(16)
        return client

    def _serve_stream(self, msg: dict, conn: WsConn, sock) -> None:
        """手机帧上传通道：凭 join 时拿到的一次性令牌挂到已配对手机上。"""
        token = str(msg.get("token") or "")
        with self.lock:
            target = self.clients.get(str(msg.get("id") or ""))
            ok = (target is not None and target.stream_token
                  and secrets.compare_digest(token.encode("ascii", "ignore"),
                                             target.stream_token.encode("ascii")))
            old_stream = target.stream_conn if ok else None
            if ok:
                target.stream_conn = conn
        if ok and old_stream is not None and old_stream is not conn:
            # 重连挂载先关旧通道，避免双 _stream_loop 并发转发重复帧。
            old_stream.alive = False
            try:
                old_stream.sock.close()
            except OSError:
                pass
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
                self._handle_binary(client, payload)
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
        # 异步最新帧派发：慢观看者不阻塞手机上行读循环，排队旧帧直接丢弃，延迟不累积。
        with self._video_cond:
            for c in targets:
                c.video_out = payload
                self._video_pending.add(c)
            if targets:
                self._video_cond.notify()

    def _video_pump(self) -> None:
        """视频帧发送线程：每个观看者只保留最新一帧（latest-wins）。

        观看者 TCP 慢时 send_binary 会阻塞——放在独立线程里，手机上行
        （摄像头/屏幕帧 + 遥控输入共用连接）永不被观看端拖住。"""
        while True:
            with self._video_cond:
                while not self._video_pending:
                    self._video_cond.wait()
                batch = [(c, c.video_out) for c in self._video_pending]
                for c in self._video_pending:
                    c.video_out = None
                self._video_pending.clear()
            for c, frame in batch:
                if frame is None or not c.conn.alive:
                    continue
                try:
                    c.conn.send_binary(frame)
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
            try:
                w = int(msg.get("w") or 0)
                h = int(msg.get("h") or 0)
            except (TypeError, ValueError):
                return  # 非法数值不掐断整个会话
            with self.lock:
                client.streaming = True
                client.stream_size = (w, h)
                client.source = "camera" if msg.get("source") == "camera" else "screen"
            self._broadcast_state()
        elif t == "cast-stop" and client.role == "phone":
            with self.lock:
                client.streaming = False
                client.source = "screen"
            self._broadcast_state()
        elif t == "watch":
            target = msg.get("target")
            with self.lock:
                client.watching = target if target in ("pc", "phone") else None
                client.watch_phone_id = str(msg.get("id") or "") or None
            if client.watching == "pc":
                self._ensure_capture()
                with self.lock:
                    cached = self._last_pc_frame
                if cached is not None:
                    # 静止画面不产新帧：补发缓存帧，新观看者立即可见。
                    with self._video_cond:
                        client.video_out = cached
                        self._video_pending.add(client)
                        self._video_cond.notify()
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
        elif t == "watching-pc" and client.role in ("phone", "ui"):
            # 本机页面「把电脑投给手机」/ 手机浮层退出都会发这条：
            # 意图按连接记账（wants_pc_push），一个浮层退出不撤销其他手机的投屏。
            on = bool(msg.get("on"))
            with self.lock:
                natives = [c for c in self.clients.values()
                           if c.role == "phone" and c.native]
                if on and not natives:
                    on = False  # 没有原生手机可收画面：拒绝意图，防空采
                client.wants_pc_push = on
                active = self._watching_pc_on()
            if active:
                self._ensure_capture()
            else:
                self._maybe_stop_capture()
            payload = {"t": "watching-pc", "on": on}
            try:
                payload["accent"] = int(msg.get("accent"))
            except (TypeError, ValueError):
                pass
            # 浮层自己退出的 off 不转发（会误关其他手机的浮层）；本机页面的 on/off 转发全部原生。
            targets = natives if (on or not client.paired) else []
            for c in targets:
                try:
                    c.conn.send_json(payload)
                except OSError:
                    c.conn.alive = False
            if not on and client.paired:
                try:
                    client.conn.send_json(payload)  # 拒绝/撤销回执：发起端按钮复位
                except OSError:
                    client.conn.alive = False
            self._broadcast_state()
        elif t == "input":
            self._handle_input(client, msg)
        elif t == "input-denied" and client.role == "phone":
            # 手机无障碍服务未启用：转发本机页面显示「开启手机操控」引导。
            self._broadcast_ui({"t": "input-denied", "id": client.id})
        elif t == "rename" and client.role == "phone":
            with self.lock:
                client.name = str(msg.get("name") or client.name)[:40]
            self._broadcast_state()
        elif t == "clip-sync" and client.role == "ui" and not client.paired:
            # 只有本机页面能开剪贴板同步；远端浮层不得自行提权
            on = bool(msg.get("on"))
            with self.lock:
                self.clip_sync = on
            if on:
                self._start_clip_thread()
            else:
                self._stop_clip_thread()
            self._broadcast_state()
            self._broadcast_ui({"t": "clip-sync", "on": on})
        elif t == "clip-set":
            self._handle_clip_set(client, msg)
        elif t == "file-begin":
            self._file_begin(client, msg)
        elif t == "file-end":
            self._file_end(client, msg)
        elif t == "file-cancel":
            self._file_cancel(client, msg)
        elif t == "files-list" and client.role == "ui" and not client.paired:
            self._files_list(client)
        elif t == "file-open" and client.role == "ui" and not client.paired:
            # 本机操作与 clip-sync 同门槛：配对远端（手机浮层也是 role=ui）
            # 不得列目录/打开/删除电脑文件，否则 file-begin 落盘 + file-open 构成免开关执行链。
            self._file_open(client, msg)
        elif t == "file-delete" and client.role == "ui" and not client.paired:
            self._file_delete(client, msg)
        elif t == "phone-call" and client.role == "ui" and not client.paired:
            self._phone_call(client, msg)
        elif t == "phone-result" and client.role == "phone":
            self._phone_result(client, msg)
        elif t == "event" and client.role == "phone":
            self._handle_event(msg)
        elif t == "events-clear" and client.role == "ui" and not client.paired:
            with self.lock:
                self.events.clear()
            self._broadcast_ui({"t": "events", "items": []})
        elif t == "phone-caps" and client.role == "phone":
            caps = msg.get("caps")
            if isinstance(caps, dict):
                with self.lock:
                    client.caps = {str(k): bool(v) for k, v in caps.items()}
                self._broadcast_state()
        elif t == "audio-watch":
            self._audio_watch(client, msg)
        elif t == "dial-phone" and client.role == "ui" and not client.paired:
            # 互联对称化：本机页面凭手机配对码主动拨号手机的 /api/cast/pair。
            self._dial_phone(client, msg)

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
            # 不能按地址区分）；本机页面 hello/ui 未配对，不允许。连接即可操作。
            wake_display()
            try:
                inject_event(msg)
            except Exception:
                pass

    # ---- 互联对称化：电脑主动拨号手机 ----

    def _dial_reply(self, client: _Client, ok: bool, error: str | None = None) -> None:
        payload = {"t": "dial-result", "ok": ok}
        if error:
            payload["error"] = error
        try:
            client.conn.send_json(payload)
        except OSError:
            client.conn.alive = False

    def _dial_phone(self, client: _Client, msg: dict) -> None:
        address = str(msg.get("address") or "").strip()
        code = str(msg.get("code") or "").strip()
        callback = str(msg.get("callback") or "").strip()
        if not re.fullmatch(r"[0-9.]+:\d{2,5}", address) or not re.fullmatch(r"\d{6}", code):
            self._dial_reply(client, False, "手机地址或配对码格式不正确")
            return
        if not 1 <= int(address.rsplit(":", 1)[1]) <= 65535:
            self._dial_reply(client, False, "手机端口超出范围")
            return
        if callback and (not re.fullmatch(r"[0-9.]+:\d{2,5}", callback)
                         or not 1 <= int(callback.rsplit(":", 1)[1]) <= 65535):
            callback = ""
        threading.Thread(target=self._dial_worker,
                         args=(client, address, code, callback), daemon=True).start()

    def _dial_worker(self, client: _Client, address: str, code: str, callback: str) -> None:
        host, port_s = address.rsplit(":", 1)
        port = int(port_s)
        if not callback:
            # 未给回连地址：用 UDP 探测通往手机的局域网出口 IP（多网卡机器上 getaddrinfo
            # 可能把 WSL/VPN 虚拟网卡排在前面，手机回连不到），端口取实际监听端口。
            try:
                probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                probe.connect((host, port))
                ip = probe.getsockname()[0]
                probe.close()
                callback = "%s:%d" % (ip, self.lan_port)
            except OSError:
                self._dial_reply(client, False, "无法确定本机局域网地址")
                return
        sock = None
        try:
            sock = socket.create_connection((host, port), timeout=5)
            sock.settimeout(8)
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            req = ("GET /api/cast/pair HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\n"
                   "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
                   "Sec-WebSocket-Version: 13\r\n\r\n" % (address, key))
            sock.sendall(req.encode("ascii"))
            rfile = sock.makefile("rb")
            status = rfile.readline().decode("ascii", "ignore")
            if "101" not in status:
                self._dial_reply(client, False, "手机未开启配对接收（请保持 App 打开在同一 Wi-Fi）")
                return
            while True:
                line = rfile.readline()
                if line in (b"\r\n", b"\n", b""):
                    break
            payload = json.dumps({"t": "pair", "code": code, "address": callback,
                                  "hubCode": self._code}, ensure_ascii=False).encode("utf-8")
            sock.sendall(ws_encode_client(payload))
            head = rfile.read(2)
            if len(head) < 2:
                self._dial_reply(client, False, "手机未应答配对请求")
                return
            length = head[1] & 0x7F
            if length == 126:
                length = struct.unpack(">H", rfile.read(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", rfile.read(8))[0]
            if length > 65536:
                self._dial_reply(client, False, "手机应答异常")
                return
            body = rfile.read(length) if length else b""
            try:
                reply = json.loads(body.decode("utf-8"))
            except ValueError:
                self._dial_reply(client, False, "手机应答异常")
                return
            if reply.get("t") == "pair-ok":
                self._dial_reply(client, True)
            else:
                self._dial_reply(client, False, str(reply.get("error") or "手机拒绝配对"))
        except ConnectionRefusedError:
            self._dial_reply(client, False, "手机拒绝连接：请在手机 App 打开互联面板后重试")
        except TimeoutError:
            self._dial_reply(client, False, "手机无应答：可能已息屏或 App 被系统回收，请点亮手机并打开 App；也请确认与电脑同一 Wi-Fi")
        except (OSError, ValueError, struct.error):
            self._dial_reply(client, False, "无法连接手机：请确认同一 Wi-Fi 且 App 已打开")
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass

    # ---- 电脑屏幕采集线程 ----

    def _pc_watchers(self) -> list[_Client]:
        with self.lock:
            return [c for c in self.clients.values() if c.watching == "pc"]

    def _pc_needed(self) -> bool:
        with self.lock:
            return self._watching_pc_on() or any(c.watching == "pc" for c in self.clients.values())

    def _ensure_capture(self) -> None:
        with self.lock:
            if (self.capture_thread is not None and self.capture_thread.is_alive()) \
                    or not capture_available():
                return
            # 每代独立 stop Event：只 set 不 clear。旧线程退出前新一代启动也不会被复活。
            stop = threading.Event()
            self.capture_stop = stop
            self.capture_thread = threading.Thread(target=self._capture_loop,
                                                   args=(stop,), daemon=True)
            self.capture_thread.start()
        self._broadcast_state()

    def _maybe_stop_capture(self) -> None:
        with self.lock:
            if self.capture_thread is None or self._pc_needed():
                return
            if self.capture_stop is not None:
                self.capture_stop.set()
            self.capture_stop = None
            self.capture_thread = None
        self._broadcast_state()

    def _capture_loop(self, stop: threading.Event) -> None:
        interval = 1.0 / CAPTURE_FPS
        me = threading.current_thread()
        keep_awake(True)   # 有人观看电脑屏幕：防息屏/休眠，否则手机端冻结在最后一帧
        screen = _GdiScreen()   # 本会话独占：DPI 感知按线程生效，DC/DIB 复用
        prev_raw: bytes | None = None
        last_frame: bytes | None = None
        static_ticks = 0
        try:
            while not stop.is_set():
                started = time.time()
                watchers = self._pc_watchers()
                # 退出判定与 _pc_needed 同口径：意图已开但浮层尚未连上时不提前自杀。
                if not watchers and not self._pc_needed():
                    break
                try:
                    jpeg, w, h, raw = screen.grab()
                except Exception:
                    if stop.wait(0.5):
                        break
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
                if frame is not None and watchers:
                    # 与手机帧同一条 latest-wins 派发线程：慢观看者不再把采屏线程
                    # 阻塞在 send_binary 上（此前一个停滞 TCP 能让所有人 45s 无帧）。
                    # 手机浮层以 role=ui watch pc 收帧；stream 通道 onBinary 为空实现，不再下发。
                    with self._video_cond:
                        for c in watchers:
                            c.video_out = frame
                            self._video_pending.add(c)
                        self._video_cond.notify()
                elapsed = time.time() - started
                stop.wait(max(0.005, interval - elapsed))
        finally:
            screen.close()
            keep_awake(False)  # 与 keep_awake(True) 同线程：撤销持续请求，恢复电源策略
        with self.lock:
            if self.capture_thread is me:
                self.capture_thread = None
                self.capture_stop = None
        self._broadcast_state()

    # ---- 互联 v2：二进制路由（LCTX 分片 / LCA1 麦克风 / LCA2 PC 声音 / 控制连接 LCF1） ----

    def _handle_binary(self, client: _Client, payload: bytes) -> None:
        if payload.startswith(b"LCTX"):
            self._route_chunk(client, payload)
        elif payload.startswith(b"LCA1"):
            if client.role != "phone":
                return
            with self.lock:
                targets = [c for c in self.clients.values()
                           if c.role == "ui" and c.audio == "phone-mic"]
            for c in targets:
                try:
                    c.conn.send_binary(payload)
                except OSError:
                    c.conn.alive = False
        elif payload.startswith(b"LCA2"):
            # 兜底：PC 页面 getDisplayMedia 自采集，转发给听 PC 声音的手机
            if client.role == "ui":
                self._send_pc_sound(payload)
        elif payload.startswith(FRAME_MAGIC) and client.role == "phone":
            # 手机页面摄像头页签：LCF1 直接走控制连接（屏幕流仍走 stream 通道）
            self._relay_binary(client, payload)

    def _send_pc_sound(self, payload: bytes) -> None:
        # 环回线程 emit 的是裸 PCM：统一在这里补 LCA2 头；
        # ui 兜底转发来的已带头则原样发，避免双重头。
        if not payload.startswith(b"LCA2"):
            payload = b"LCA2" + payload
        with self.lock:
            targets = [c for c in self.clients.values()
                       if c.role == "phone" and c.audio == "pc-sound"]
        for c in targets:
            try:
                c.conn.send_binary(payload)
            except OSError:
                c.conn.alive = False

    # ---- 剪贴板同步 ----

    def _start_clip_thread(self) -> None:
        with self.lock:
            if self.clip_thread is not None and self.clip_thread.is_alive():
                return
            stop = threading.Event()   # 每代独立，同 capture：stop→start 不复活旧线程
            self.clip_stop = stop
            self.clip_thread = threading.Thread(target=self._clip_loop,
                                                args=(stop,), daemon=True)
            self.clip_thread.start()

    def _stop_clip_thread(self) -> None:
        with self.lock:
            if self.clip_stop is not None:
                self.clip_stop.set()
            self.clip_stop = None
            self.clip_thread = None

    def _clip_loop(self, stop: threading.Event) -> None:
        me = threading.current_thread()
        prev = clip_read()   # 基线：开启时不把已有内容当新变化重播
        while not stop.is_set():
            stop.wait(0.8)
            if stop.is_set():
                break
            with self.lock:
                if not self.clip_sync:
                    break
                own = self._clip_own_write
                self._clip_own_write = False
            text = clip_read()   # 阻塞 IO 在锁外
            if text is None:
                continue
            if own:
                prev = text      # 枢纽自己刚写的内容：只更新基线，不回声
                continue
            if prev is None:
                prev = text
                continue
            if text == prev:
                continue
            prev = text
            self._publish_clip(text, "pc", None)
        with self.lock:
            if self.clip_thread is me:
                self.clip_thread = None
        self._broadcast_state()

    def _publish_clip(self, text: str, origin: str, exclude: _Client | None) -> None:
        text = text[:CLIP_MAX_CHARS]
        with self.lock:
            if self.last_clip is not None and self.last_clip["text"] == text:
                return   # 去重：与最近一条相同则忽略
            clip = {"text": text, "ts": int(time.time() * 1000), "origin": origin}
            self.last_clip = clip
            targets = [c for c in self.clients.values() if c is not exclude]
        for c in targets:
            try:
                c.conn.send_json(dict(clip, t="clip"))
            except OSError:
                c.conn.alive = False

    def _handle_clip_set(self, client: _Client, msg: dict) -> None:
        text = str(msg.get("text") or "")[:CLIP_MAX_CHARS]
        if not text:
            return
        with self.lock:
            if self.last_clip is not None and self.last_clip["text"] == text:
                return
            origin = "phone" if client.paired else "pc"
            write_pc = self.clip_sync and origin == "phone"
            if write_pc:
                self._clip_own_write = True
        if write_pc and not clip_write(text):   # 阻塞 IO 在锁外
            with self.lock:
                self._clip_own_write = False
        self._publish_clip(text, origin, client)

    # ---- 文件互传 ----

    def _transfer_dir(self, tr: dict) -> Path:
        return self.recv_dir / "照片" if tr.get("dir") == "photos" else self.recv_dir

    def _file_begin(self, client: _Client, msg: dict) -> None:
        tid = str(msg.get("id") or "")
        if not re.fullmatch(r"[0-9a-fA-F]{8}", tid):
            return
        tid = tid.lower()
        to = msg.get("to")
        try:
            size = max(0, int(msg.get("size") or 0))
        except (TypeError, ValueError):
            return  # 非法数值不掐断整个会话
        name = _sanitize_filename(msg.get("name"))
        if to == "phone" and client.role == "ui":
            with self.lock:
                if tid in self.transfers:
                    return
                # 多台 phone 在线时优先原生 CastService 连接（页面直连/浮层不收文件/RPC），
                # 无原生连接再退回最先 join 的 phone。
                phone = next((c for c in self.clients.values()
                              if c.role == "phone" and c.native), None) \
                    or next((c for c in self.clients.values() if c.role == "phone"), None)
                if phone is not None:
                    self.transfers[tid] = {"id": tid, "src": client, "dst": phone,
                                           "to": "phone", "name": name, "size": size,
                                           "done": 0, "last_prog": 0.0, "last_bytes": 0}
            if phone is None:
                try:
                    client.conn.send_json({"t": "file-done", "id": tid,
                                           "ok": False, "error": "手机未连接"})
                except OSError:
                    client.conn.alive = False
                return
            try:
                phone.conn.send_json(dict(msg, id=tid, name=name, **{"from": client.id}))
            except OSError:
                phone.conn.alive = False
        elif to == "pc" and client.role == "phone":
            tr = {"id": tid, "src": client, "dst": None, "to": "pc",
                  "dir": "photos" if msg.get("dir") == "photos" else "",
                  "name": name, "size": size, "done": 0,
                  "last_prog": 0.0, "last_bytes": 0, "fh": None, "part": None, "path": None}
            with self.lock:
                if tid in self.transfers:
                    return
                self.transfers[tid] = tr   # 先登记防重复 id；磁盘 IO 在锁外
            directory = self._transfer_dir(tr)
            error = None
            try:
                directory.mkdir(parents=True, exist_ok=True)
                stem, dot, suffix = name.rpartition(".")
                if not dot or not stem:
                    stem, suffix = name, ""
                else:
                    suffix = "." + suffix
                fh = None
                for n in range(1, 1000):
                    cand = name if n == 1 else "%s(%d)%s" % (stem, n, suffix)
                    path = directory / cand
                    if path.exists():
                        continue
                    part = path.with_name(cand + ".part")
                    try:
                        fh = open(part, "xb")   # 独占创建：并发同名传输各占一个 .part
                        break
                    except FileExistsError:
                        continue
                if fh is None:
                    raise OSError("同名文件过多")
            except OSError as exc:
                error = str(exc)
            if error:
                with self.lock:
                    if self.transfers.get(tid) is tr:
                        self.transfers.pop(tid, None)
                try:
                    client.conn.send_json({"t": "file-done", "id": tid,
                                           "ok": False, "error": error})
                except OSError:
                    client.conn.alive = False
                return
            tr["path"], tr["part"], tr["fh"] = path, part, fh
            tr["ready"] = True   # 发布标志：取消线程见 ready 才负责关句柄删 .part
            with self.lock:
                registered = self.transfers.get(tid) is tr and client.conn.alive
                mine = self.transfers.get(tid) is tr
                if not registered and mine:
                    self.transfers.pop(tid, None)
            if not registered and mine:
                # 建盘期间对端已断开且未被取消线程接管：自行回收 .part
                try:
                    fh.close()
                except OSError:
                    pass
                try:
                    part.unlink()
                except OSError:
                    pass
                return
            if not registered:
                return   # 已被取消线程接管：句柄与 .part 由其清理
            try:
                client.conn.send_json({"t": "file-accept", "id": tid})
            except OSError:
                client.conn.alive = False
        elif to == "ui" and client.role == "phone" and msg.get("req"):
            req = str(msg.get("req"))
            with self.lock:
                entry = self.rpc_pending.get(req)
                ui = entry[0] if entry is not None else None
                if tid in self.transfers:
                    ui = None
                if ui is not None:
                    self.transfers[tid] = {"id": tid, "src": client, "dst": ui,
                                           "to": "ui", "name": name, "size": size,
                                           "done": 0, "last_prog": 0.0, "last_bytes": 0}
            if ui is None:
                try:
                    client.conn.send_json({"t": "file-done", "id": tid,
                                           "ok": False, "error": "页面连接已断开"})
                except OSError:
                    client.conn.alive = False
                return
            try:
                ui.conn.send_json(dict(msg, id=tid, name=name, **{"from": client.id}))
            except OSError:
                ui.conn.alive = False

    def _route_chunk(self, client: _Client, payload: bytes) -> None:
        if len(payload) < 16 or len(payload) > 16 + CHUNK_MAX_BYTES:
            return
        tid = payload[4:12].decode("ascii", "ignore").lower()
        with self.lock:
            tr = self.transfers.get(tid)
            if tr is None or tr["src"] is not client:
                return
        data = payload[16:]
        if tr["to"] == "pc":
            fh = tr["fh"]
            if fh is None or not tr.get("ready"):   # 建盘未完成/accept 前的分片：丢弃
                return
            if tr["size"] > 0 and tr["done"] + len(data) > tr["size"]:
                # 超出声明大小：拒绝写入，防异常/恶意分片填满磁盘。
                self._finish_pc(tr, False, "数据超出声明大小")
                return
            try:
                fh.write(data)   # 句柄只被发起连接的读线程使用，无需额外锁
            except (OSError, ValueError):
                self._finish_pc(tr, False, "写入失败")
                return
            tr["done"] += len(data)
            now = time.time()
            if data and (tr["done"] - tr["last_bytes"] >= 256 * 1024
                         or now - tr["last_prog"] >= 0.2):
                tr["last_bytes"], tr["last_prog"] = tr["done"], now
                self._broadcast_ui({"t": "file-progress", "id": tid,
                                    "done": tr["done"], "size": tr["size"]})
        else:
            dst = tr["dst"]
            try:
                dst.conn.send_binary(payload)   # 原样转发（含 LCTX 头）
            except OSError:
                dst.conn.alive = False
                self._cancel_transfer(tid, "连接已断开")
                return
            tr["done"] += len(data)
            now = time.time()
            if data and (tr["done"] - tr["last_bytes"] >= 256 * 1024
                         or now - tr["last_prog"] >= 0.2):
                tr["last_bytes"], tr["last_prog"] = tr["done"], now
                try:
                    client.conn.send_json({"t": "file-progress", "id": tid,
                                           "done": tr["done"], "size": tr["size"]})
                except OSError:
                    client.conn.alive = False

    def _file_end(self, client: _Client, msg: dict) -> None:
        tid = str(msg.get("id") or "").lower()
        ok = bool(msg.get("ok", True))
        receipt = None
        with self.lock:
            tr = self.transfers.get(tid)
            if tr is None:
                return
            if tr["dst"] is client and tr.get("src_done"):
                # 接收端回执（CastTransfer/页面契约：落盘完成或失败都回 file-end）：
                # 转发给发送端后才真正收尾，手机写盘失败不再被报成成功。
                self.transfers.pop(tid, None)
                receipt = {"t": "file-done", "id": tid, "ok": ok,
                           "name": tr["name"], "size": tr["done"]}
                if not ok:
                    receipt["error"] = str(msg.get("error") or "接收方写入失败")
                src = tr["src"]
            elif tr["src"] is client and not tr.get("src_done"):
                src = None
                if tr["to"] != "pc":
                    # 发送完成：转发给接收端并等回执；60s 无回执由维护线程超时收尾。
                    tr["src_done"] = time.time()
            else:
                return
        if receipt is not None:
            try:
                src.conn.send_json(receipt)
            except OSError:
                src.conn.alive = False
            return
        if tr["to"] == "pc":
            self._finish_pc(tr, ok, None if ok else "发送方报告失败")
        else:
            try:
                tr["dst"].conn.send_json({"t": "file-end", "id": tid, "ok": ok})
            except OSError:
                tr["dst"].conn.alive = False

    def _finish_pc(self, tr: dict, ok: bool, error: str | None) -> None:
        tid = tr["id"]
        with self.lock:
            if self.transfers.get(tid) is not tr:
                return   # 已被取消/结束：防止二次收尾
            self.transfers.pop(tid, None)
        fh, part, path = tr["fh"], tr["part"], tr["path"]
        if fh is not None:
            try:
                fh.close()
            except OSError:
                pass
        final = None
        if ok and error is None:
            try:
                # os.rename 在 Windows 目标存在即失败（os.replace 会静默覆盖）：
                # 检查与改名之间的同名新文件不会被冲掉，撞名就换 (n) 重试。
                for _ in range(5):
                    try:
                        os.rename(part, path)
                        final = path
                        break
                    except FileExistsError:
                        path = _unique_path(path.parent, path.name)
                if final is None:
                    raise OSError("同名文件过多")
            except OSError as exc:
                ok, error = False, str(exc)
        if final is None:
            try:
                part.unlink()
            except OSError:
                pass
        size = tr["done"]
        if final is not None:
            try:
                size = final.stat().st_size
            except OSError:
                pass
        done = {"t": "file-done", "id": tid, "ok": final is not None,
                "name": final.name if final else tr["name"], "size": size}
        if final is not None:
            done["path"] = str(final)
        if error:
            done["error"] = error
        try:
            tr["src"].conn.send_json(done)
        except OSError:
            tr["src"].conn.alive = False
        self._broadcast_ui(done)

    def _file_cancel(self, client: _Client, msg: dict) -> None:
        tid = str(msg.get("id") or "").lower()
        with self.lock:
            tr = self.transfers.get(tid)
            if tr is None or (tr["src"] is not client and tr["dst"] is not client):
                return
        self._cancel_transfer(tid, "已取消")

    def _cancel_transfer(self, tid: str, error: str) -> None:
        with self.lock:
            tr = self.transfers.get(tid)
            if tr is None:
                return
            if tr["to"] == "pc" and not tr.get("ready"):
                return   # 建盘尚未完成：由 _file_begin 自己回滚，避免半初始化清理
            self.transfers.pop(tid, None)
        if tr["to"] == "pc":
            if tr["fh"] is not None:
                try:
                    tr["fh"].close()
                except OSError:
                    pass
            if tr["part"] is not None:
                try:
                    tr["part"].unlink()   # 断线/取消不留半截文件
                except OSError:
                    pass
        done = {"t": "file-done", "id": tid, "ok": False,
                "name": tr["name"], "size": tr["done"], "error": error}
        for c in (tr["src"], tr["dst"]):
            if c is None:
                continue
            try:
                c.conn.send_json(done)
            except OSError:
                c.conn.alive = False
        if tr["to"] == "pc":
            self._broadcast_ui(done)

    def _cancel_transfers(self, client: _Client) -> None:
        """连接断开：取消其参与的全部传输（删 .part），并清掉它挂起的 RPC。"""
        with self.lock:
            tids = [tid for tid, tr in self.transfers.items()
                    if tr["src"] is client or tr["dst"] is client]
            failed = []
            for r, (ui, phone) in list(self.rpc_pending.items()):
                if ui is client:
                    self.rpc_pending.pop(r, None)
                elif phone is client:
                    # 目标手机断连：给请求方回失败，UI 不再永久悬挂。
                    self.rpc_pending.pop(r, None)
                    failed.append((r, ui))
        for tid in tids:
            self._cancel_transfer(tid, "连接已断开")
        for r, ui in failed:
            try:
                ui.conn.send_json({"t": "phone-result", "req": r,
                                   "ok": False, "error": "手机连接已断开"})
            except OSError:
                ui.conn.alive = False

    def _recv_file_path(self, name: str) -> Path | None:
        """仅允许接收目录（含照片子目录）内的常规文件，防路径穿越。"""
        name = str(name or "")
        if not name or "/" in name or "\\" in name or "\x00" in name:
            return None
        for directory in (self.recv_dir, self.recv_dir / "照片"):
            p = directory / name
            try:
                if p.is_file() and p.resolve().parent == directory.resolve():
                    return p
            except OSError:
                continue
        return None

    def _files_list(self, client: _Client) -> None:
        items = []
        for directory, sub in ((self.recv_dir, ""), (self.recv_dir / "照片", "photos")):
            try:
                entries = list(directory.iterdir())
            except OSError:
                continue
            for p in entries:
                try:
                    if not p.is_file() or p.name.endswith(".part"):
                        continue
                    st = p.stat()
                except OSError:
                    continue
                items.append({"name": p.name, "size": st.st_size,
                              "ts": int(st.st_mtime * 1000), "dir": sub})
        items.sort(key=lambda it: it["ts"], reverse=True)
        try:
            client.conn.send_json({"t": "files", "items": items[:200]})
        except OSError:
            client.conn.alive = False

    def _file_open(self, client: _Client, msg: dict) -> None:
        p = self._recv_file_path(msg.get("name"))
        error = None
        if p is None:
            error = "文件不存在"
        else:
            try:
                os.startfile(str(p))
            except OSError as exc:
                error = str(exc)
        if error:
            try:
                client.conn.send_json({"t": "file-error",
                                       "name": str(msg.get("name") or ""), "error": error})
            except OSError:
                client.conn.alive = False
        else:
            try:
                client.conn.send_json({"t": "file-opened",
                                       "name": str(msg.get("name") or "")})
            except OSError:
                client.conn.alive = False

    def _file_delete(self, client: _Client, msg: dict) -> None:
        p = self._recv_file_path(msg.get("name"))
        if p is not None:
            try:
                p.unlink()
            except OSError:
                pass
        self._files_list(client)

    # ---- RPC（phone-call / phone-result） ----

    def _phone_call(self, client: _Client, msg: dict) -> None:
        req = str(msg.get("req") or "")
        if not req:
            return
        with self.lock:
            phone = next((c for c in self.clients.values()
                          if c.role == "phone" and c.native), None) \
                or next((c for c in self.clients.values() if c.role == "phone"), None)
            if phone is not None:
                self.rpc_pending[req] = (client, phone)
        if phone is None:
            try:
                client.conn.send_json({"t": "phone-result", "req": req,
                                       "ok": False, "error": "手机未连接"})
            except OSError:
                client.conn.alive = False
            return
        try:
            phone.conn.send_json(dict(msg, ui=client.id))
        except OSError:
            phone.conn.alive = False
            with self.lock:
                entry = self.rpc_pending.get(req)
                if entry is not None and entry[0] is client:
                    self.rpc_pending.pop(req, None)
            try:
                client.conn.send_json({"t": "phone-result", "req": req,
                                       "ok": False, "error": "手机未连接"})
            except OSError:
                client.conn.alive = False

    def _phone_result(self, client: _Client, msg: dict) -> None:
        req = str(msg.get("req") or "")
        with self.lock:
            entry = self.rpc_pending.get(req)
        # 校验来源：只有被请求的那台手机能回结果，防其他配对端伪造。
        # 不 pop：photo-get 的 phone-result 可能先回，原图 file-begin 仍要凭 req 找到 ui；
        # 映射随任一端断开清理（_cancel_transfers），同 req 重发会覆盖。
        if entry is None or entry[1] is not client:
            return
        try:
            entry[0].conn.send_json(msg)
        except OSError:
            entry[0].conn.alive = False

    # ---- 通知 / 短信 / 来电事件 ----

    def _handle_event(self, msg: dict) -> None:
        if msg.get("kind") not in ("notify", "sms", "call"):
            return
        ev = dict(msg)
        ev["t"] = "event"
        ev.setdefault("ts", int(time.time() * 1000))
        with self.lock:
            self.events.append(ev)
        self._broadcast_ui(ev)

    # ---- 音频（手机麦克风 LCA1 / PC 环回 LCA2） ----

    def _audio_watch(self, client: _Client, msg: dict) -> None:
        on = msg.get("on")
        if on not in (None, "phone-mic", "pc-sound"):
            on = None
        if on == "phone-mic" and client.role != "ui":
            on = None
        with self.lock:
            client.audio = on
            # 按剩余订阅者聚合决定手机麦克风开关：多个 ui 时一个退订不误停其他订阅
            want_mic = any(c.role == "ui" and c.audio == "phone-mic"
                           for c in self.clients.values())
            phones = [c for c in self.clients.values() if c.role == "phone"]
        if client.role == "ui":
            for c in phones:
                try:
                    c.conn.send_json({"t": "audio-req", "on": want_mic})
                except OSError:
                    c.conn.alive = False
        # ui 订阅 'pc-sound' 表示页面自采集兜底模式，不起环回线程
        if on == "pc-sound" and client.role == "phone":
            self._ensure_audio()
        else:
            self._maybe_stop_audio()
        self._broadcast_state()

    def _audio_needed(self) -> bool:
        with self.lock:
            return any(c.role == "phone" and c.audio == "pc-sound"
                       for c in self.clients.values())

    def _ensure_audio(self) -> None:
        with self.lock:
            if self.audio_thread is not None and self.audio_thread.is_alive():
                return
            # 每代独立 stop Event：环回线程 deadline=inf，被 clear 复活会双线程双份音频。
            stop = threading.Event()
            self.audio_stop = stop
            self.audio_thread = threading.Thread(target=self._audio_loop,
                                                 args=(stop,), daemon=True)
            self.audio_thread.start()
        self._broadcast_state()

    def _maybe_stop_audio(self) -> None:
        with self.lock:
            if self.audio_thread is None or self._audio_needed():
                return
            if self.audio_stop is not None:
                self.audio_stop.set()
            self.audio_stop = None
            self.audio_thread = None
        self._broadcast_state()

    def _audio_loop(self, stop: threading.Event) -> None:
        me = threading.current_thread()
        with self.lock:
            self.audio_error = ""
        try:
            _wasapi_loopback(self._send_pc_sound, stop, float("inf"))
        except Exception as exc:
            with self.lock:
                self.audio_error = str(exc)   # 设备无声/格式不符：如实记录，页面走兜底
        with self.lock:
            if self.audio_thread is me:
                self.audio_thread = None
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
            if self.clip_sync and (self.clip_thread is None
                                   or not self.clip_thread.is_alive()):
                self._start_clip_thread()   # 轮询线程意外退出：自动补起
            if self._audio_needed() and (self.audio_thread is None
                                         or not self.audio_thread.is_alive()):
                self._ensure_audio()
            if self._pc_needed() and (self.capture_thread is None
                                      or not self.capture_thread.is_alive()):
                self._ensure_capture()   # 采集线程退出与意图开启之间的间隙：兜底补起
            now = time.time()
            with self.lock:
                stale = [tid for tid, tr in self.transfers.items()
                         if tr.get("src_done") and now - tr["src_done"] > 60]
            for tid in stale:
                self._cancel_transfer(tid, "接收方未确认（超时）")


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


# ---------------- 自测入口（--selftest clip|audio） ----------------

def _selftest_clip() -> int:
    probe = "人生日历剪贴板自测 %d" % int(time.time())
    old = clip_read()
    if not clip_write(probe):
        print("clip selftest FAIL: 写系统剪贴板失败（OpenClipboard/SetClipboardData）")
        return 1
    got = None
    for _ in range(10):
        time.sleep(0.1)
        got = clip_read()
        if got == probe:
            break
    if got != probe:
        print("clip selftest FAIL: 读回不一致 写=%r 读=%r" % (probe, got))
        return 1
    print("clip selftest OK: 写→读往返一致 %r" % got)
    if old is not None and old != probe:
        clip_write(old)   # 尽量恢复用户原剪贴板
    return 0


def _selftest_audio() -> int:
    chunks: list[bytes] = []
    err = []

    def worker():
        try:
            _wasapi_loopback(lambda pcm: chunks.append(pcm),
                             threading.Event(), time.monotonic() + 2.0)
        except Exception as exc:
            err.append(exc)

    th = threading.Thread(target=worker, daemon=True)
    th.start()
    th.join(6)
    if err:
        print("audio selftest FAIL: WASAPI 环回不可用: %s" % err[0])
        return 1
    data = b"".join(chunks)
    if not data:
        print("audio selftest: 2 秒采集 0 字节（设备静音且无缓冲事件，或采集失败）")
        return 1
    samples = array.array("h")
    samples.frombytes(data[:len(data) // 2 * 2])
    peak = max((abs(s) for s in samples), default=0)
    print("audio selftest OK: 2 秒采集 %d 字节，峰值 %d/32767，%s"
          % (len(data), peak, "静音（当前无播放声音）" if peak == 0 else "有声音信号"))
    return 0


if __name__ == "__main__":
    import sys
    if len(sys.argv) >= 3 and sys.argv[1] == "--selftest":
        if sys.argv[2] == "clip":
            sys.exit(_selftest_clip())
        if sys.argv[2] == "audio":
            sys.exit(_selftest_audio())
        print("用法: python cast_hub.py --selftest clip|audio")
        sys.exit(2)
