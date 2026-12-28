#!/usr/bin/env python3
"""
NewRDP v2 Desktop Agent (Service Provider)
- Registers with Linux signaling server & obtains 9-digit session ID
- Probes UDP Rendezvous endpoint for P2P NAT hole punching
- Shows Consent Prompt (Allow/Reject + granular permissions) on incoming requests
- Streams dirty-rect delta video over E2EE NRP2 (UDP P2P or Relay fallback)
- Handles remote mouse/keyboard, auto-synced clipboard, and bidirectional file transfer
"""

import argparse
import asyncio
import hashlib
import io
import json
import os
import platform
import random
import socket
import struct
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set
from urllib.parse import urlparse

import mss
import pyperclip
import websockets
from PIL import Image, ImageChops
from pynput import keyboard, mouse

# Allow importing shared/nrp_protocol.py both from repo layout and downloaded launcher layout
BASE_DIR = Path(__file__).resolve().parent
for candidate in (BASE_DIR / "shared", BASE_DIR.parent / "shared", BASE_DIR):
    if (candidate / "nrp_protocol.py").exists():
        sys.path.insert(0, str(candidate))
        break

from nrp_protocol import MSG_FILE_CHUNK, MSG_JSON, NRP2Transport  # noqa: E402

AGENT_VERSION = "2.0.0"
FILE_CHUNK_BYTES = 16 * 1024

SPECIAL_KEY_MAP = {
    "Enter": keyboard.Key.enter,
    "Return": keyboard.Key.enter,
    "NumpadEnter": keyboard.Key.enter,
    "Tab": keyboard.Key.tab,
    "Space": keyboard.Key.space,
    "space": keyboard.Key.space,
    "Backspace": keyboard.Key.backspace,
    "BackSpace": keyboard.Key.backspace,
    "Escape": keyboard.Key.esc,
    "Delete": keyboard.Key.delete,
    "Insert": keyboard.Key.insert,
    "Home": keyboard.Key.home,
    "End": keyboard.Key.end,
    "Prior": keyboard.Key.page_up,
    "PageUp": keyboard.Key.page_up,
    "Next": keyboard.Key.page_down,
    "PageDown": keyboard.Key.page_down,
    "Up": keyboard.Key.up,
    "ArrowUp": keyboard.Key.up,
    "Down": keyboard.Key.down,
    "ArrowDown": keyboard.Key.down,
    "Left": keyboard.Key.left,
    "ArrowLeft": keyboard.Key.left,
    "Right": keyboard.Key.right,
    "ArrowRight": keyboard.Key.right,
    "Caps_Lock": keyboard.Key.caps_lock,
    "CapsLock": keyboard.Key.caps_lock,
    "Shift_L": keyboard.Key.shift_l,
    "ShiftLeft": keyboard.Key.shift_l,
    "Shift_R": keyboard.Key.shift_r,
    "ShiftRight": keyboard.Key.shift_r,
    "Control_L": keyboard.Key.ctrl_l,
    "ControlLeft": keyboard.Key.ctrl_l,
    "Control_R": keyboard.Key.ctrl_r,
    "ControlRight": keyboard.Key.ctrl_r,
    "Alt_L": keyboard.Key.alt_l,
    "AltLeft": keyboard.Key.alt_l,
    "Alt_R": keyboard.Key.alt_r,
    "AltRight": keyboard.Key.alt_r,
    "Super_L": keyboard.Key.cmd_l,
    "MetaLeft": keyboard.Key.cmd_l,
    "Super_R": keyboard.Key.cmd_r,
    "MetaRight": keyboard.Key.cmd_r,
    "Win_L": keyboard.Key.cmd_l,
    "Win_R": keyboard.Key.cmd_r,
    "Print": keyboard.Key.print_screen,
    "PrintScreen": keyboard.Key.print_screen,
    "F1": keyboard.Key.f1,
    "F2": keyboard.Key.f2,
    "F3": keyboard.Key.f3,
    "F4": keyboard.Key.f4,
    "F5": keyboard.Key.f5,
    "F6": keyboard.Key.f6,
    "F7": keyboard.Key.f7,
    "F8": keyboard.Key.f8,
    "F9": keyboard.Key.f9,
    "F10": keyboard.Key.f10,
    "F11": keyboard.Key.f11,
    "F12": keyboard.Key.f12,
}


def format_session_id(session_id: str) -> str:
    digits = "".join(ch for ch in session_id if ch.isdigit())
    if len(digits) == 9:
        return f"{digits[:3]} {digits[3:6]} {digits[6:]}"
    return session_id


def generate_pin(length: int = 6) -> str:
    return "".join(str(random.randint(0, 9)) for _ in range(length))


def probe_monitors() -> Dict[str, Any]:
    with mss.mss() as sct:
        monitors = []
        raw_monitors = sct.monitors[1:] if len(sct.monitors) > 1 else sct.monitors
        for idx, mon in enumerate(raw_monitors, start=1):
            monitors.append(
                {
                    "index": idx,
                    "left": mon["left"],
                    "top": mon["top"],
                    "width": mon["width"],
                    "height": mon["height"],
                }
            )
        primary = monitors[0] if monitors else {"width": 1920, "height": 1080, "left": 0, "top": 0}
        return {"width": primary["width"], "height": primary["height"], "monitors": monitors}


def resolve_pynput_key(keysym: Optional[str], char: Optional[str] = None):
    if keysym and keysym in SPECIAL_KEY_MAP:
        return SPECIAL_KEY_MAP[keysym]
    if keysym and keysym.startswith("Key") and len(keysym) == 4:
        return keyboard.KeyCode.from_char(keysym[3].lower())
    if keysym and keysym.startswith("Digit") and len(keysym) == 6:
        return keyboard.KeyCode.from_char(keysym[5])
    if char and len(char) == 1:
        return keyboard.KeyCode.from_char(char)
    if keysym and len(keysym) == 1:
        return keyboard.KeyCode.from_char(keysym)
    return None


class InputController:
    def __init__(self, monitors: List[Dict[str, Any]]):
        self.mouse = mouse.Controller()
        self.keyboard = keyboard.Controller()
        self.monitors = monitors
        self.current_monitor_index = 1
        self.pressed_keys: Set[Any] = set()
        self._lock = threading.Lock()

    def set_monitors(self, monitors: List[Dict[str, Any]], current_index: int):
        with self._lock:
            self.monitors = monitors
            self.current_monitor_index = current_index

    def _active_monitor(self) -> Dict[str, Any]:
        for mon in self.monitors:
            if mon["index"] == self.current_monitor_index:
                return mon
        return self.monitors[0] if self.monitors else {"left": 0, "top": 0, "width": 1920, "height": 1080}

    def _to_abs(self, norm_x: float, norm_y: float):
        mon = self._active_monitor()
        nx = min(1.0, max(0.0, float(norm_x)))
        ny = min(1.0, max(0.0, float(norm_y)))
        x = int(mon["left"] + nx * max(1, mon["width"] - 1))
        y = int(mon["top"] + ny * max(1, mon["height"] - 1))
        return x, y

    @staticmethod
    def _map_button(name: str) -> mouse.Button:
        if name == "right":
            return mouse.Button.right
        if name == "middle":
            return mouse.Button.middle
        return mouse.Button.left

    def handle_event(self, msg: Dict[str, Any]):
        etype = msg.get("type")
        if etype == "mouse_move":
            self.mouse.position = self._to_abs(msg.get("x", 0), msg.get("y", 0))
        elif etype == "mouse_down":
            self.mouse.position = self._to_abs(msg.get("x", 0), msg.get("y", 0))
            self.mouse.press(self._map_button(msg.get("button", "left")))
        elif etype == "mouse_up":
            self.mouse.position = self._to_abs(msg.get("x", 0), msg.get("y", 0))
            self.mouse.release(self._map_button(msg.get("button", "left")))
        elif etype == "mouse_wheel":
            self.mouse.position = self._to_abs(msg.get("x", 0), msg.get("y", 0))
            self.mouse.scroll(int(msg.get("deltaX", 0)), int(msg.get("deltaY", 0)))
        elif etype == "key_down":
            k = resolve_pynput_key(msg.get("code") or msg.get("keysym"), msg.get("char"))
            if k is not None:
                self.keyboard.press(k)
                self.pressed_keys.add(k)
        elif etype == "key_up":
            k = resolve_pynput_key(msg.get("code") or msg.get("keysym"), msg.get("char"))
            if k is not None:
                self.keyboard.release(k)
                self.pressed_keys.discard(k)
        elif etype == "key_combo":
            resolved = [resolve_pynput_key(c) for c in (msg.get("keys") or [])]
            resolved = [k for k in resolved if k is not None]
            for k in resolved:
                self.keyboard.press(k)
            for k in reversed(resolved):
                self.keyboard.release(k)
        elif etype == "type_text":
            text = msg.get("text", "")
            if text:
                self.keyboard.type(text)

    def release_all_keys(self):
        for k in list(self.pressed_keys):
            try:
                self.keyboard.release(k)
            except Exception:
                pass
        self.pressed_keys.clear()


class NewRDPAgentV2:
    def __init__(
        self,
        server_url: str,
        pin: Optional[str],
        agent_key: str = "",
        auto_accept: bool = False,
    ):
        self.server_url = server_url
        self.server_host = urlparse(server_url).hostname or "127.0.0.1"
        self.pin = pin
        self.agent_key = agent_key
        self.auto_accept = auto_accept

        self.hostname = socket.gethostname()
        self.os_name = f"{platform.system()} {platform.release()}"
        self.screen_info = probe_monitors()
        self.input_ctrl = InputController(self.screen_info["monitors"])

        self.session_id_9digit: Optional[str] = None
        self.resume_secret: Optional[str] = None
        self.active_sid: Optional[str] = None
        self.supporter_name: Optional[str] = None
        self.permissions = {"input": True, "clipboard": True, "files": True}
        self.transport_mode = "IDLE"
        self.rtt_ms = 0
        self.status_text = "در حال اتصال به سرور..."

        self.stream_quality = 70
        self.stream_fps = 24
        self.stream_scale = 0.85
        self.monitor_index = 1
        self._force_keyframe = True

        self.streaming_active = threading.Event()
        self.stop_event = threading.Event()
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.ws = None

        self._last_clipboard = ""
        self._clipboard_lock = threading.Lock()
        self._uploads: Dict[str, Dict[str, Any]] = {}

        self._ui_callback = None
        self._consent_handler = None

        self.transport = NRP2Transport(
            on_message=self._on_p2p_message,
            on_mode_change=self._on_transport_mode,
            on_rtt_update=self._on_rtt_update,
        )

    def set_ui_callback(self, cb):
        self._ui_callback = cb

    def set_consent_handler(self, handler):
        self._consent_handler = handler

    def _notify_ui(self):
        if self._ui_callback:
            try:
                self._ui_callback()
            except Exception:
                pass

    def _on_transport_mode(self, mode: str, addr):
        self.transport_mode = mode
        if mode in ("P2P", "RELAY"):
            self._force_keyframe = True
            self.streaming_active.set()
            label = f"P2P مستقیم ({addr[0]}:{addr[1]})" if mode == "P2P" and addr else "Relay رمزنگاری‌شده"
            self.status_text = f"متصل به {self.supporter_name or 'پشتیبان'} · {label}"
        else:
            self.streaming_active.clear()
        self._notify_ui()

    def _on_rtt_update(self, rtt_ms: int):
        self.rtt_ms = rtt_ms
        self._notify_ui()

    def _send_relay_bytes(self, raw_frame: bytes):
        if self.ws and self.loop:
            asyncio.run_coroutine_threadsafe(self.ws.send(raw_frame), self.loop)

    def _notify_relay_fallback(self):
        if self.ws and self.loop and self.active_sid:
            asyncio.run_coroutine_threadsafe(
                self.ws.send(json.dumps({"type": "relay_fallback", "sessionId": self.active_sid})),
                self.loop,
            )

    def _capture_loop(self):
        prev_img: Optional[Image.Image] = None
        last_keyframe_at = 0.0

        with mss.mss() as sct:
            while not self.stop_event.is_set():
                if not self.streaming_active.is_set():
                    prev_img = None
                    time.sleep(0.08)
                    continue

                t0 = time.perf_counter()
                try:
                    monitors = sct.monitors
                    idx = self.monitor_index
                    if idx < 1 or idx >= len(monitors):
                        idx = 1 if len(monitors) > 1 else 0
                    mon = monitors[idx]

                    shot = sct.grab(mon)
                    img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")

                    scale = self.stream_scale
                    if 0.25 <= scale < 0.99:
                        new_w = max(320, int(img.width * scale))
                        new_h = max(200, int(img.height * scale))
                        img = img.resize((new_w, new_h), Image.Resampling.BILINEAR)

                    now = time.monotonic()
                    need_full = (
                        self._force_keyframe
                        or prev_img is None
                        or prev_img.size != img.size
                        or (now - last_keyframe_at) >= 5.0
                    )

                    if need_full:
                        self._force_keyframe = False
                        last_keyframe_at = now
                        buf = io.BytesIO()
                        img.save(buf, format="JPEG", quality=self.stream_quality)
                        hdr = struct.pack(">BHHHHHH", 0, img.width, img.height, 0, 0, img.width, img.height)
                        self.transport.send_video_frame(hdr + buf.getvalue())
                        prev_img = img
                    else:
                        diff_bbox = ImageChops.difference(img, prev_img).getbbox()
                        if diff_bbox:
                            x0, y0, x1, y1 = diff_bbox
                            rw, rh = x1 - x0, y1 - y0
                            area_ratio = (rw * rh) / float(img.width * img.height)
                            buf = io.BytesIO()
                            if area_ratio > 0.60:
                                img.save(buf, format="JPEG", quality=self.stream_quality)
                                hdr = struct.pack(">BHHHHHH", 0, img.width, img.height, 0, 0, img.width, img.height)
                            else:
                                crop = img.crop(diff_bbox)
                                crop.save(buf, format="WEBP", quality=min(90, self.stream_quality + 10))
                                hdr = struct.pack(">BHHHHHH", 2, img.width, img.height, x0, y0, rw, rh)
                            self.transport.send_video_frame(hdr + buf.getvalue())
                            prev_img = img
                except Exception as exc:
                    print(f"[capture] error: {exc}", file=sys.stderr)
                    time.sleep(0.25)

                frame_budget = 1.0 / max(1, self.stream_fps)
                elapsed = time.perf_counter() - t0
                if elapsed < frame_budget:
                    time.sleep(frame_budget - elapsed)

    def _on_p2p_message(self, msg_kind: int, payload: bytes):
        if msg_kind == MSG_FILE_CHUNK:
            self._handle_incoming_file_chunk(payload)
            return

        if msg_kind != MSG_JSON:
            return

        try:
            msg = json.loads(payload.decode("utf-8"))
        except Exception:
            return

        mtype = msg.get("type")

        # Input events (enforces input permission)
        if mtype in {
            "mouse_move",
            "mouse_down",
            "mouse_up",
            "mouse_wheel",
            "key_down",
            "key_up",
            "key_combo",
            "type_text",
        }:
            if self.permissions.get("input"):
                self.input_ctrl.handle_event(msg)
            return

        if mtype == "clipboard_set":
            if not self.permissions.get("clipboard"):
                return
            text = str(msg.get("text") or "")
            with self._clipboard_lock:
                self._last_clipboard = text
                try:
                    pyperclip.copy(text)
                except Exception:
                    pass
            return

        if mtype == "clipboard_get":
            if not self.permissions.get("clipboard"):
                return
            try:
                text = pyperclip.paste() or ""
            except Exception:
                text = ""
            self.transport.send_json({"type": "clipboard_data", "text": text})
            return

        if mtype == "stream_config":
            if "quality" in msg:
                self.stream_quality = max(25, min(95, int(msg["quality"])))
            if "maxFps" in msg:
                self.stream_fps = max(1, min(60, int(msg["maxFps"])))
            if "scale" in msg:
                self.stream_scale = max(0.25, min(1.0, float(msg["scale"])))
            if "monitorIndex" in msg:
                self.monitor_index = max(1, int(msg["monitorIndex"]))
                self.input_ctrl.set_monitors(self.screen_info["monitors"], self.monitor_index)
            self._force_keyframe = True
            return

        if mtype == "request_keyframe":
            self._force_keyframe = True
            return

        # File Manager operations (enforces files permission)
        if mtype == "fs_list":
            if not self.permissions.get("files"):
                self.transport.send_json({"type": "fs_error", "message": "File access denied by user"})
                return
            self._handle_fs_list(msg.get("path"))
            return

        if mtype == "fs_download_req":
            if not self.permissions.get("files"):
                self.transport.send_json({"type": "fs_error", "message": "File access denied by user"})
                return
            threading.Thread(
                target=self._send_file_to_controller,
                args=(msg.get("transferId"), msg.get("path")),
                daemon=True,
            ).start()
            return

        if mtype == "fs_upload_start":
            if not self.permissions.get("files"):
                self.transport.send_json({"type": "fs_error", "message": "File access denied by user"})
                return
            self._start_incoming_upload(msg)

    def _handle_fs_list(self, req_path: Optional[str]):
        try:
            target = Path(req_path).expanduser().resolve() if req_path else Path.home()
            if not target.exists() or not target.is_dir():
                target = Path.home()
            entries = []
            for item in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
                try:
                    st = item.stat()
                    entries.append(
                        {
                            "name": item.name,
                            "isDir": item.is_dir(),
                            "size": 0 if item.is_dir() else st.st_size,
                        }
                    )
                except Exception:
                    continue
            parent = str(target.parent) if target.parent != target else str(target)
            self.transport.send_json(
                {
                    "type": "fs_list_result",
                    "path": str(target),
                    "parent": parent,
                    "entries": entries[:500],
                }
            )
        except Exception as exc:
            self.transport.send_json({"type": "fs_error", "message": str(exc)})

    def _send_file_to_controller(self, transfer_id: str, file_path: str):
        try:
            p = Path(file_path).expanduser().resolve()
            if not p.is_file():
                self.transport.send_json({"type": "fs_error", "transferId": transfer_id, "message": "File not found"})
                return
            size = p.stat().st_size
            self.transport.send_json(
                {
                    "type": "fs_download_start",
                    "transferId": transfer_id,
                    "name": p.name,
                    "size": size,
                }
            )
            sha = hashlib.sha256()
            offset = 0
            with p.open("rb") as f:
                while not self.stop_event.is_set() and self.active_sid:
                    chunk = f.read(FILE_CHUNK_BYTES)
                    if not chunk:
                        break
                    sha.update(chunk)
                    meta = json.dumps({"tid": transfer_id, "off": offset}).encode("utf-8")
                    packet = struct.pack(">BH", 1, len(meta)) + meta + chunk
                    self.transport.send_file_chunk(packet)
                    offset += len(chunk)
                    time.sleep(0.002)

            self.transport.send_json(
                {
                    "type": "fs_download_end",
                    "transferId": transfer_id,
                    "sha256": sha.hexdigest(),
                    "size": offset,
                }
            )
        except Exception as exc:
            self.transport.send_json({"type": "fs_error", "transferId": transfer_id, "message": str(exc)})

    def _start_incoming_upload(self, msg: Dict[str, Any]):
        tid = msg.get("transferId")
        dest_dir = Path(msg.get("destDir") or str(Path.home())).expanduser().resolve()
        filename = Path(str(msg.get("name") or "uploaded.bin")).name
        dest_path = dest_dir / f"{filename}.part"
        final_path = dest_dir / filename
        try:
            dest_dir.mkdir(parents=True, exist_ok=True)
            fh = dest_path.open("wb")
            self._uploads[tid] = {
                "fh": fh,
                "part": dest_path,
                "final": final_path,
                "sha": hashlib.sha256(),
                "expected_sha": msg.get("sha256"),
                "size": int(msg.get("size", 0)),
                "received": 0,
            }
        except Exception as exc:
            self.transport.send_json({"type": "fs_error", "transferId": tid, "message": str(exc)})

    def _handle_incoming_file_chunk(self, payload: bytes):
        if len(payload) < 3:
            return
        subkind, meta_len = struct.unpack(">BH", payload[:3])
        meta = json.loads(payload[3 : 3 + meta_len].decode("utf-8"))
        data = payload[3 + meta_len :]
        tid = meta.get("tid")
        up = self._uploads.get(tid)
        if not up:
            return

        if subkind == 1:
            up["fh"].write(data)
            up["sha"].update(data)
            up["received"] += len(data)
        elif subkind == 2:
            up["fh"].close()
            actual_sha = up["sha"].hexdigest()
            expected = meta.get("sha256") or up.get("expected_sha")
            if expected and actual_sha != expected:
                up["part"].unlink(missing_ok=True)
                self.transport.send_json({"type": "fs_error", "transferId": tid, "message": "Checksum mismatch"})
            else:
                up["part"].replace(up["final"])
                self.transport.send_json({"type": "fs_upload_ok", "transferId": tid, "path": str(up["final"])})
            self._uploads.pop(tid, None)

    async def _clipboard_watcher_loop(self, stop_conn: asyncio.Event):
        try:
            with self._clipboard_lock:
                self._last_clipboard = pyperclip.paste() or ""
        except Exception:
            pass

        while not self.stop_event.is_set() and not stop_conn.is_set():
            await asyncio.sleep(0.35)
            if not self.active_sid or not self.permissions.get("clipboard"):
                continue
            try:
                current = pyperclip.paste() or ""
                with self._clipboard_lock:
                    if current != self._last_clipboard:
                        self._last_clipboard = current
                        self.transport.send_json({"type": "clipboard_data", "text": current})
            except Exception:
                pass

    def _ask_consent(self, invite: Dict[str, Any]) -> Optional[Dict[str, bool]]:
        if invite.get("pinMatched") or self.auto_accept:
            return {"input": True, "clipboard": True, "files": True}
        if self._consent_handler:
            return self._consent_handler(invite)
        # CLI fallback prompt
        supporter = invite.get("supporterName", "Unknown")
        ans = input(f"\n[!] Incoming connection from '{supporter}' ({invite.get('supporterIp')}). Allow? [y/N]: ")
        if ans.strip().lower() in ("y", "yes"):
            return {"input": True, "clipboard": True, "files": True}
        return None

    async def _handle_invite(self, ws, msg: Dict[str, Any]):
        sid = msg["sessionId"]
        loop = asyncio.get_running_loop()
        perms = await loop.run_in_executor(None, self._ask_consent, msg)
        if not perms:
            await ws.send(json.dumps({"type": "session_reject", "sessionId": sid, "reason": "کاربر درخواست اتصال را رد کرد"}))
            return

        self.permissions = perms
        self.supporter_name = msg.get("supporterName", "پشتیبان")
        await ws.send(
            json.dumps(
                {
                    "type": "session_accept",
                    "sessionId": sid,
                    "pubKey": self.transport.crypto.public_b64,
                    "permissions": perms,
                    "localEndpoints": self.transport.get_local_endpoints(),
                }
            )
        )

    def close_active_session(self):
        sid = self.active_sid
        self.active_sid = None
        self.streaming_active.clear()
        self.input_ctrl.release_all_keys()
        self.transport.reset_session_state()
        self.transport_mode = "IDLE"
        self.status_text = "آماده اتصال (آنلاین)"
        if sid and self.ws and self.loop:
            asyncio.run_coroutine_threadsafe(
                self.ws.send(json.dumps({"type": "session_close", "sessionId": sid})),
                self.loop,
            )
        self._notify_ui()

    def update_pin(self, new_pin: Optional[str]):
        self.pin = new_pin
        if self.ws and self.loop:
            asyncio.run_coroutine_threadsafe(
                self.ws.send(json.dumps({"type": "agent_update_pin", "pin": new_pin})),
                self.loop,
            )
        self._notify_ui()

    async def run_async(self):
        self.loop = asyncio.get_running_loop()
        threading.Thread(target=self._capture_loop, daemon=True).start()

        backoff = 1.0
        while not self.stop_event.is_set():
            try:
                self.status_text = "در حال اتصال به سرور واسط..."
                self._notify_ui()

                async with websockets.connect(
                    self.server_url,
                    max_size=20 * 1024 * 1024,
                    ping_interval=25,
                    ping_timeout=60,
                ) as ws:
                    self.ws = ws
                    backoff = 1.0

                    reg = {
                        "type": "agent_register",
                        "pin": self.pin,
                        "agentKey": self.agent_key,
                        "hostname": self.hostname,
                        "os": self.os_name,
                        "screen": self.screen_info,
                        "localEndpoints": self.transport.get_local_endpoints(),
                        "version": AGENT_VERSION,
                    }
                    if self.session_id_9digit and self.resume_secret:
                        reg["resumeId"] = self.session_id_9digit
                        reg["resumeSecret"] = self.resume_secret
                    await ws.send(json.dumps(reg))

                    stop_conn = asyncio.Event()
                    clip_task = asyncio.create_task(self._clipboard_watcher_loop(stop_conn))

                    try:
                        async for raw in ws:
                            if isinstance(raw, bytes):
                                self.transport.handle_relay_packet(raw)
                                continue

                            try:
                                msg = json.loads(raw)
                            except json.JSONDecodeError:
                                continue

                            mtype = msg.get("type")
                            if mtype == "agent_registered":
                                self.session_id_9digit = msg["id"]
                                self.resume_secret = msg["resumeSecret"]
                                udp_port = int(msg.get("udpPort", 8080))
                                probe_token = msg.get("probeToken", "")

                                # Show ID and status immediately — do NOT block waiting for UDP probe
                                self.status_text = "Online (ready)"
                                print("=" * 52)
                                print(" NewRDP v2 Agent Online")
                                print(f" Session ID : {format_session_id(self.session_id_9digit)}")
                                print(f" Unattended : {self.pin or '(consent prompt required)'}")
                                print("=" * 52)
                                self._notify_ui()

                                # Send local endpoints immediately so controller can start
                                await ws.send(json.dumps({
                                    "type": "update_endpoints",
                                    "localEndpoints": self.transport.get_local_endpoints(),
                                }))

                                # Run UDP probe in background — does NOT block websocket ping/pong
                                async def _do_probe(_ws=ws, _host=self.server_host, _port=udp_port, _token=probe_token):
                                    try:
                                        pub_ep = await asyncio.get_running_loop().run_in_executor(
                                            None, self.transport.probe_server, _host, _port, _token
                                        )
                                        print(f" Public UDP : {pub_ep or 'Unavailable (Relay fallback)'}")
                                        if _ws.open:
                                            await _ws.send(json.dumps({
                                                "type": "update_endpoints",
                                                "localEndpoints": self.transport.get_local_endpoints(),
                                            }))
                                    except Exception:
                                        pass
                                asyncio.create_task(_do_probe())

                            elif mtype == "session_invite":
                                asyncio.create_task(self._handle_invite(ws, msg))

                            elif mtype == "error":
                                err_msg = msg.get("message", "Unknown server error")
                                self.status_text = f"خطا: {err_msg}"
                                print(f"[agent] server error ({msg.get('code')}): {err_msg}", file=sys.stderr)
                                self._notify_ui()
                                if msg.get("code") == "UNAUTHORIZED_AGENT":
                                    self.stop_event.set()
                                    break

                            elif mtype == "p2p_start":
                                self.active_sid = msg["sessionId"]
                                self.permissions = msg.get("permissions", self.permissions)
                                self.transport.start_session(
                                    session_id=self.active_sid,
                                    peer_pub_key=msg["peerPubKey"],
                                    peer_public_endpoint=msg.get("peerPublicEndpoint"),
                                    peer_local_endpoints=msg.get("peerLocalEndpoints"),
                                    relay_send_fn=self._send_relay_bytes,
                                    relay_fallback_notify_fn=self._notify_relay_fallback,
                                )

                            elif mtype == "relay_fallback":
                                if msg.get("sessionId") == self.active_sid:
                                    self.transport.force_relay_mode()

                            elif mtype == "session_closed":
                                if msg.get("sessionId") == self.active_sid:
                                    self.active_sid = None
                                    self.streaming_active.clear()
                                    self.input_ctrl.release_all_keys()
                                    self.transport.reset_session_state()
                                    self.transport_mode = "IDLE"
                                    self.status_text = "آماده اتصال (آنلاین)"
                                    self._notify_ui()
                    finally:
                        stop_conn.set()
                        clip_task.cancel()
                        self.streaming_active.clear()
                        self.input_ctrl.release_all_keys()
                        self.transport.reset_session_state()
                        self.ws = None

            except Exception as exc:
                self.streaming_active.clear()
                self.status_text = f"قطع ارتباط؛ تلاش مجدد ({int(backoff)}s)..."
                self._notify_ui()
                print(f"[agent] error: {exc}. Reconnecting in {backoff:.1f}s...")
                await asyncio.sleep(backoff)
                backoff = min(15.0, backoff * 1.5)


def start_with_gui(agent: NewRDPAgentV2) -> bool:
    try:
        import tkinter as tk
        from tkinter import messagebox
    except Exception:
        return False

    try:
        root = tk.Tk()
    except Exception:
        return False

    root.title("NewRDP Agent (خدمات‌دهنده)")
    root.geometry("430x360")
    root.resizable(False, False)
    root.configure(bg="#0b1020")

    status_var = tk.StringVar(value=agent.status_text)
    id_var = tk.StringVar(value="--- --- ---")
    pin_var = tk.StringVar(value=agent.pin or "(نیاز به تایید دستی)")
    rtt_var = tk.StringVar(value="")

    tk.Label(root, text="NewRDP v2 Agent", fg="#eef2ff", bg="#0b1020", font=("Segoe UI", 15, "bold")).pack(pady=(14, 2))
    tk.Label(root, textvariable=status_var, fg="#4ade80", bg="#0b1020", font=("Segoe UI", 10)).pack()
    tk.Label(root, textvariable=rtt_var, fg="#93c5fd", bg="#0b1020", font=("Consolas", 9)).pack(pady=(0, 10))

    card = tk.Frame(root, bg="#131b31", padx=18, pady=14, highlightbackground="#2a3763", highlightthickness=1)
    card.pack(fill="x", padx=22)

    tk.Label(card, text="شماره جلسه شما:", fg="#9aa7cc", bg="#131b31", font=("Segoe UI", 9)).pack(anchor="w")
    id_row = tk.Frame(card, bg="#131b31")
    id_row.pack(fill="x", pady=(2, 10))
    tk.Label(id_row, textvariable=id_var, fg="#ffffff", bg="#131b31", font=("Consolas", 20, "bold")).pack(side="left")

    def copy_id():
        if agent.session_id_9digit:
            root.clipboard_clear()
            root.clipboard_append(agent.session_id_9digit)

    tk.Button(id_row, text="کپی شماره", command=copy_id, bg="#4f7cff", fg="#fff", relief="flat", padx=10).pack(side="right")

    tk.Label(card, text="پین اتصال بدون تایید (اختیاری):", fg="#9aa7cc", bg="#131b31", font=("Segoe UI", 9)).pack(anchor="w")
    pin_row = tk.Frame(card, bg="#131b31")
    pin_row.pack(fill="x", pady=(2, 4))
    tk.Label(pin_row, textvariable=pin_var, fg="#93c5fd", bg="#131b31", font=("Consolas", 13, "bold")).pack(side="left")
    tk.Button(
        pin_row,
        text="پین جدید",
        command=lambda: agent.update_pin(generate_pin()),
        bg="#1b2544",
        fg="#eef2ff",
        relief="flat",
        padx=8,
    ).pack(side="right")

    btn_row = tk.Frame(root, bg="#0b1020")
    btn_row.pack(fill="x", padx=22, pady=14)
    tk.Button(
        btn_row,
        text="قطع دسترسی فعلی",
        command=agent.close_active_session,
        bg="#e14b5a",
        fg="#fff",
        relief="flat",
        padx=12,
        pady=6,
    ).pack(side="left")

    tk.Label(root, text=agent.server_url, fg="#64748b", bg="#0b1020", font=("Consolas", 8)).pack(side="bottom", pady=6)

    def gui_consent_prompt(invite: Dict[str, Any]) -> Optional[Dict[str, bool]]:
        done = threading.Event()
        result: Dict[str, Any] = {"perms": None}

        def show_dialog():
            dlg = tk.Toplevel(root)
            dlg.title("درخواست اتصال جدید")
            dlg.geometry("360x260")
            dlg.configure(bg="#131b31")
            dlg.attributes("-topmost", True)
            dlg.grab_set()

            supporter = invite.get("supporterName", "پشتیبان")
            ip = invite.get("supporterIp", "")
            tk.Label(
                dlg,
                text=f"پشتیبان «{supporter}» درخواست اتصال دارد",
                fg="#ffffff",
                bg="#131b31",
                font=("Segoe UI", 11, "bold"),
            ).pack(pady=(16, 4))
            tk.Label(dlg, text=f"IP: {ip}", fg="#9aa7cc", bg="#131b31", font=("Consolas", 9)).pack(pady=(0, 12))

            v_input = tk.BooleanVar(value=True)
            v_clip = tk.BooleanVar(value=True)
            v_files = tk.BooleanVar(value=True)

            for text, var in (
                ("کنترل موس و کیبورد", v_input),
                ("همگام‌سازی کلیپ‌بورد", v_clip),
                ("ارسال و دریافت فایل", v_files),
            ):
                tk.Checkbutton(
                    dlg,
                    text=text,
                    variable=var,
                    bg="#131b31",
                    fg="#eef2ff",
                    selectcolor="#0b1020",
                    activebackground="#131b31",
                    activeforeground="#fff",
                ).pack(anchor="w", padx=32)

            def accept():
                result["perms"] = {"input": v_input.get(), "clipboard": v_clip.get(), "files": v_files.get()}
                dlg.destroy()
                done.set()

            def reject():
                result["perms"] = None
                dlg.destroy()
                done.set()

            row = tk.Frame(dlg, bg="#131b31")
            row.pack(pady=16)
            tk.Button(row, text="اجازه اتصال", command=accept, bg="#22c55e", fg="#fff", relief="flat", padx=14, pady=6).pack(
                side="left", padx=8
            )
            tk.Button(row, text="رد کردن", command=reject, bg="#e14b5a", fg="#fff", relief="flat", padx=14, pady=6).pack(
                side="left", padx=8
            )
            dlg.protocol("WM_DELETE_WINDOW", reject)

        root.after(0, show_dialog)
        if not done.wait(timeout=45.0):
            root.after(0, lambda: dlg.destroy() if "dlg" in locals() and dlg.winfo_exists() else None)
            return None
        return result["perms"]

    def refresh_ui():
        status_var.set(agent.status_text)
        id_var.set(format_session_id(agent.session_id_9digit) if agent.session_id_9digit else "--- --- ---")
        pin_var.set(agent.pin or "(نیاز به تایید دستی)")
        if agent.transport_mode == "P2P" and agent.rtt_ms > 0:
            rtt_var.set(f"P2P Direct · {agent.rtt_ms} ms")
        elif agent.transport_mode == "RELAY":
            rtt_var.set("Encrypted Relay Mode")
        else:
            rtt_var.set("")

    agent.set_ui_callback(lambda: root.after(0, refresh_ui))
    agent.set_consent_handler(gui_consent_prompt)

    threading.Thread(target=lambda: asyncio.run(agent.run_async()), daemon=True).start()

    def on_close():
        agent.stop_event.set()
        agent.transport.close()
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    root.mainloop()
    return True


def main():
    parser = argparse.ArgumentParser(description="NewRDP v2 Desktop Agent")
    parser.add_argument("--server", default=os.environ.get("NEWRDP_SERVER", "ws://localhost:8080/ws"))
    parser.add_argument("--pin", default=None, help="Optional unattended PIN")
    parser.add_argument("--no-pin", action="store_true", help="Require manual consent popup for every session")
    parser.add_argument("--agent-key", default=os.environ.get("NEWRDP_AGENT_KEY", ""))
    parser.add_argument("--auto-accept", action="store_true", help="Auto-accept incoming connections (headless)")
    parser.add_argument("--no-gui", action="store_true")
    args = parser.parse_args()

    pin = None if args.no_pin else args.pin
    agent = NewRDPAgentV2(
        server_url=args.server,
        pin=pin,
        agent_key=args.agent_key,
        auto_accept=args.auto_accept,
    )

    if not args.no_gui and start_with_gui(agent):
        return

    try:
        asyncio.run(agent.run_async())
    except KeyboardInterrupt:
        agent.stop_event.set()
        agent.transport.close()


if __name__ == "__main__":
    main()
