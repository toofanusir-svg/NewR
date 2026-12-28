#!/usr/bin/env python3
"""
NewRDP v2 Desktop Controller (Supporter / Client)
- Authenticates with Linux signaling server (username + password)
- Connects to Agent via UDP P2P hole punching (with E2EE Relay fallback)
- Renders delta-encoded remote desktop in native Tkinter + Pillow window
- Forwards mouse & OS keyboard shortcuts (Alt+Tab, Win, etc.)
- Seamless bidirectional OS clipboard sync + Remote File Manager (Upload/Download)
"""

import argparse
import asyncio
import hashlib
import io
import json
import os
import struct
import sys
import threading
import time
import tkinter as tk
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from tkinter import filedialog, messagebox, ttk
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import pyperclip
import websockets
from PIL import Image, ImageTk

BASE_DIR = Path(__file__).resolve().parent
for candidate in (BASE_DIR / "shared", BASE_DIR.parent / "shared", BASE_DIR):
    if (candidate / "nrp_protocol.py").exists():
        sys.path.insert(0, str(candidate))
        break

from nrp_protocol import MSG_FILE_CHUNK, MSG_JSON, MSG_VIDEO_FRAME, NRP2Transport  # noqa: E402

FILE_CHUNK_BYTES = 16 * 1024


def http_login(server_http: str, username: str, password: str) -> Dict[str, Any]:
    url = server_http.rstrip("/") + "/api/login"
    body = json.dumps({"username": username, "password": password}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="ignore")
        try:
            return json.loads(raw)
        except Exception:
            return {"ok": False, "message": f"HTTP {exc.code}"}
    except Exception as exc:
        return {"ok": False, "message": str(exc)}


def http_to_ws(server_http: str) -> str:
    parsed = urlparse(server_http.strip())
    scheme = "wss" if parsed.scheme == "https" else "ws"
    netloc = parsed.netloc or parsed.path
    return f"{scheme}://{netloc}/ws"


class ControllerSessionClient:
    """Async signaling + NRP2 P2P session backend for the Desktop Controller UI."""

    def __init__(self, server_http: str, token: str, username: str, callbacks: Dict[str, Any]):
        self.server_http = server_http.rstrip("/")
        self.ws_url = http_to_ws(self.server_http)
        self.server_host = urlparse(self.ws_url).hostname or "127.0.0.1"
        self.token = token
        self.username = username
        self.cb = callbacks

        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.ws = None
        self.stop_event = threading.Event()

        self.active_sid: Optional[str] = None
        self.permissions = {"input": True, "clipboard": True, "files": True}
        self.agent_info: Dict[str, Any] = {}
        self.transport_mode = "IDLE"
        self.rtt_ms = 0

        self.frame_img: Optional[Image.Image] = None
        self.frame_lock = threading.Lock()
        self.last_clipboard = ""
        self.clipboard_auto = True
        self.clipboard_lock = threading.Lock()

        self._downloads: Dict[str, Dict[str, Any]] = {}

        self.transport = NRP2Transport(
            on_message=self._on_p2p_message,
            on_mode_change=self._on_mode_change,
            on_rtt_update=self._on_rtt_update,
        )

    def _send_relay_bytes(self, raw_frame: bytes):
        if self.ws and self.loop:
            asyncio.run_coroutine_threadsafe(self.ws.send(raw_frame), self.loop)

    def _notify_relay_fallback(self):
        if self.ws and self.loop and self.active_sid:
            asyncio.run_coroutine_threadsafe(
                self.ws.send(json.dumps({"type": "relay_fallback", "sessionId": self.active_sid})),
                self.loop,
            )

    def _on_mode_change(self, mode: str, addr: Optional[Tuple[str, int]]):
        self.transport_mode = mode
        if self.cb.get("on_mode"):
            self.cb["on_mode"](mode, addr)
        if mode in ("P2P", "RELAY"):
            self.transport.send_json({"type": "request_keyframe"})

    def _on_rtt_update(self, rtt_ms: int):
        self.rtt_ms = rtt_ms
        if self.cb.get("on_rtt"):
            self.cb["on_rtt"](rtt_ms)

    def _on_p2p_message(self, msg_kind: int, payload: bytes):
        if msg_kind == MSG_VIDEO_FRAME:
            self._handle_video_frame(payload)
            return
        if msg_kind == MSG_FILE_CHUNK:
            self._handle_download_chunk(payload)
            return
        if msg_kind != MSG_JSON:
            return

        try:
            msg = json.loads(payload.decode("utf-8"))
        except Exception:
            return

        mtype = msg.get("type")
        if mtype == "clipboard_data":
            text = str(msg.get("text") or "")
            if self.clipboard_auto and self.permissions.get("clipboard"):
                with self.clipboard_lock:
                    self.last_clipboard = text
                    try:
                        pyperclip.copy(text)
                    except Exception:
                        pass
            if self.cb.get("on_clipboard"):
                self.cb["on_clipboard"](text)
        elif mtype == "fs_list_result":
            if self.cb.get("on_fs_list"):
                self.cb["on_fs_list"](msg)
        elif mtype == "fs_download_start":
            tid = msg.get("transferId")
            if tid in self._downloads:
                self._downloads[tid]["expected_size"] = msg.get("size", 0)
        elif mtype == "fs_download_end":
            self._finish_download(msg)
        elif mtype == "fs_upload_ok":
            if self.cb.get("on_transfer_status"):
                self.cb["on_transfer_status"](msg.get("transferId"), f"آپلود کامل شد: {msg.get('path')}")
        elif mtype == "fs_error":
            if self.cb.get("on_transfer_status"):
                self.cb["on_transfer_status"](msg.get("transferId"), f"خطا: {msg.get('message')}")

    def _handle_video_frame(self, payload: bytes):
        if len(payload) < 13:
            return
        fkind, full_w, full_h, x, y, w, h = struct.unpack(">BHHHHHH", payload[:13])
        img_bytes = payload[13:]
        try:
            patch = Image.open(io.BytesIO(img_bytes)).convert("RGB")
        except Exception:
            return

        with self.frame_lock:
            if fkind == 0 or self.frame_img is None or self.frame_img.size != (full_w, full_h):
                if patch.size != (full_w, full_h):
                    canvas = Image.new("RGB", (full_w, full_h))
                    canvas.paste(patch, (x, y))
                    self.frame_img = canvas
                else:
                    self.frame_img = patch
            else:
                self.frame_img.paste(patch, (x, y))
            snapshot = self.frame_img.copy()

        if self.cb.get("on_frame"):
            self.cb["on_frame"](snapshot, len(payload))

    def _handle_download_chunk(self, payload: bytes):
        if len(payload) < 3:
            return
        subkind, meta_len = struct.unpack(">BH", payload[:3])
        meta = json.loads(payload[3 : 3 + meta_len].decode("utf-8"))
        data = payload[3 + meta_len :]
        tid = meta.get("tid")
        dl = self._downloads.get(tid)
        if not dl or subkind != 1:
            return
        dl["fh"].write(data)
        dl["sha"].update(data)
        dl["received"] += len(data)
        if self.cb.get("on_transfer_progress"):
            self.cb["on_transfer_progress"](tid, dl["received"], dl.get("expected_size", 0))

    def _finish_download(self, msg: Dict[str, Any]):
        tid = msg.get("transferId")
        dl = self._downloads.pop(tid, None)
        if not dl:
            return
        dl["fh"].close()
        actual_sha = dl["sha"].hexdigest()
        if msg.get("sha256") and actual_sha != msg["sha256"]:
            dl["part"].unlink(missing_ok=True)
            if self.cb.get("on_transfer_status"):
                self.cb["on_transfer_status"](tid, "خطای Checksum در دانلود فایل")
        else:
            dl["part"].replace(dl["final"])
            if self.cb.get("on_transfer_status"):
                self.cb["on_transfer_status"](tid, f"دانلود کامل شد: {dl['final']}")

    def start_download(self, remote_path: str, local_save_path: Path) -> str:
        tid = uuid.uuid4().hex[:12]
        part = local_save_path.with_suffix(local_save_path.suffix + ".part")
        fh = part.open("wb")
        self._downloads[tid] = {
            "fh": fh,
            "part": part,
            "final": local_save_path,
            "sha": hashlib.sha256(),
            "received": 0,
            "expected_size": 0,
        }
        self.transport.send_json({"type": "fs_download_req", "transferId": tid, "path": remote_path})
        return tid

    def start_upload(self, local_file: Path, remote_dir: str) -> str:
        tid = uuid.uuid4().hex[:12]

        def worker():
            try:
                size = local_file.stat().st_size
                sha = hashlib.sha256()
                with local_file.open("rb") as f:
                    while True:
                        b = f.read(65536)
                        if not b:
                            break
                        sha.update(b)
                digest = sha.hexdigest()

                self.transport.send_json(
                    {
                        "type": "fs_upload_start",
                        "transferId": tid,
                        "name": local_file.name,
                        "destDir": remote_dir,
                        "size": size,
                        "sha256": digest,
                    }
                )
                sent = 0
                with local_file.open("rb") as f:
                    while self.active_sid and not self.stop_event.is_set():
                        chunk = f.read(FILE_CHUNK_BYTES)
                        if not chunk:
                            break
                        meta = json.dumps({"tid": tid, "off": sent}).encode("utf-8")
                        self.transport.send_file_chunk(struct.pack(">BH", 1, len(meta)) + meta + chunk)
                        sent += len(chunk)
                        if self.cb.get("on_transfer_progress"):
                            self.cb["on_transfer_progress"](tid, sent, size)
                        time.sleep(0.002)

                end_meta = json.dumps({"tid": tid, "sha256": digest}).encode("utf-8")
                self.transport.send_file_chunk(struct.pack(">BH", 2, len(end_meta)) + end_meta)
            except Exception as exc:
                if self.cb.get("on_transfer_status"):
                    self.cb["on_transfer_status"](tid, f"خطای آپلود: {exc}")

        threading.Thread(target=worker, daemon=True).start()
        return tid

    def refresh_agents(self):
        if self.ws and self.loop:
            asyncio.run_coroutine_threadsafe(self.ws.send(json.dumps({"type": "list_agents"})), self.loop)

    def request_session(self, target_id: str, pin: str):
        if self.ws and self.loop:
            payload = {
                "type": "session_request",
                "targetId": target_id,
                "pin": pin,
                "pubKey": self.transport.crypto.public_b64,
                "localEndpoints": self.transport.get_local_endpoints(),
            }
            asyncio.run_coroutine_threadsafe(self.ws.send(json.dumps(payload)), self.loop)

    def close_session(self):
        sid = self.active_sid
        self.active_sid = None
        self.transport.reset_session_state()
        self.transport_mode = "IDLE"
        if sid and self.ws and self.loop:
            asyncio.run_coroutine_threadsafe(
                self.ws.send(json.dumps({"type": "session_close", "sessionId": sid})),
                self.loop,
            )

    async def _clipboard_watcher(self, stop_conn: asyncio.Event):
        try:
            with self.clipboard_lock:
                self.last_clipboard = pyperclip.paste() or ""
        except Exception:
            pass

        while not self.stop_event.is_set() and not stop_conn.is_set():
            await asyncio.sleep(0.35)
            if not self.active_sid or not self.clipboard_auto or not self.permissions.get("clipboard"):
                continue
            try:
                curr = pyperclip.paste() or ""
                with self.clipboard_lock:
                    if curr != self.last_clipboard:
                        self.last_clipboard = curr
                        self.transport.send_json({"type": "clipboard_set", "text": curr})
            except Exception:
                pass

    async def run_async(self):
        self.loop = asyncio.get_running_loop()
        while not self.stop_event.is_set():
            try:
                async with websockets.connect(self.ws_url, max_size=20 * 1024 * 1024, ping_interval=20) as ws:
                    self.ws = ws
                    await ws.send(
                        json.dumps(
                            {
                                "type": "controller_auth",
                                "token": self.token,
                                "localEndpoints": self.transport.get_local_endpoints(),
                            }
                        )
                    )

                    stop_conn = asyncio.Event()
                    clip_task = asyncio.create_task(self._clipboard_watcher(stop_conn))

                    try:
                        async for raw in ws:
                            if isinstance(raw, bytes):
                                self.transport.handle_relay_packet(raw)
                                continue

                            msg = json.loads(raw)
                            mtype = msg.get("type")

                            if mtype == "controller_ready":
                                udp_port = int(msg.get("udpPort", 8080))
                                probe_token = msg.get("probeToken", "")
                                await self.loop.run_in_executor(
                                    None, self.transport.probe_server, self.server_host, udp_port, probe_token
                                )
                                await ws.send(
                                    json.dumps(
                                        {
                                            "type": "update_endpoints",
                                            "localEndpoints": self.transport.get_local_endpoints(),
                                        }
                                    )
                                )
                                if self.cb.get("on_agents"):
                                    self.cb["on_agents"](msg.get("agents", []))

                            elif mtype == "agents_list":
                                if self.cb.get("on_agents"):
                                    self.cb["on_agents"](msg.get("agents", []))

                            elif mtype == "session_pending":
                                if self.cb.get("on_pending"):
                                    self.cb["on_pending"](msg)

                            elif mtype == "session_rejected":
                                if self.cb.get("on_rejected"):
                                    self.cb["on_rejected"](msg.get("reason", "Rejected"))

                            elif mtype == "error":
                                if self.cb.get("on_error"):
                                    self.cb["on_error"](msg.get("message", "Error"))

                            elif mtype == "p2p_start":
                                self.active_sid = msg["sessionId"]
                                self.permissions = msg.get("permissions", self.permissions)
                                self.agent_info = msg.get("agentInfo", {})
                                if self.cb.get("on_session_started"):
                                    self.cb["on_session_started"](self.agent_info, self.permissions)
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
                                    self.transport.reset_session_state()
                                    if self.cb.get("on_session_closed"):
                                        self.cb["on_session_closed"](msg.get("reason", "Session closed"))
                    finally:
                        stop_conn.set()
                        clip_task.cancel()
                        self.ws = None
            except Exception as exc:
                if self.cb.get("on_error"):
                    self.cb["on_error"](f"اتصال به سرور قطع شد: {exc}")
                await asyncio.sleep(3)


class ControllerGUI:
    def __init__(self, initial_server: str):
        self.root = tk.Tk()
        self.root.title("NewRDP v2 Controller (پشتیبان)")
        self.root.geometry("560x520")
        self.root.configure(bg="#0b1020")

        self.server_var = tk.StringVar(value=initial_server)
        self.user_var = tk.StringVar(value="admin")
        self.pass_var = tk.StringVar(value="")
        self.target_id_var = tk.StringVar(value="")
        self.pin_var = tk.StringVar(value="")

        self.client: Optional[ControllerSessionClient] = None
        self.viewer_win: Optional[tk.Toplevel] = None
        self.file_win: Optional[tk.Toplevel] = None
        self.canvas: Optional[tk.Canvas] = None
        self.photo_ref = None
        self.img_rect = (0, 0, 1, 1)  # x, y, w, h inside canvas
        self.last_move_ts = 0.0
        self.fps_cnt = 0
        self.bytes_cnt = 0
        self.metrics_label = None
        self.mode_label = None

        self.remote_dir_var = tk.StringVar(value="")
        self.file_tree = None
        self.transfer_status_var = tk.StringVar(value="آماده انتقال فایل")

        self._build_login_frame()
        self.root.protocol("WM_DELETE_WINDOW", self._on_app_close)

    def _build_login_frame(self):
        self.login_frame = tk.Frame(self.root, bg="#131b31", padx=24, pady=24, highlightbackground="#2a3763", highlightthickness=1)
        self.login_frame.pack(fill="both", expand=True, padx=24, pady=24)

        tk.Label(self.login_frame, text="ورود پشتیبان — NewRDP v2", fg="#fff", bg="#131b31", font=("Segoe UI", 15, "bold")).pack(
            pady=(0, 16)
        )

        for label, var, show in (
            ("آدرس سرور لینوکس (HTTP/HTTPS):", self.server_var, None),
            ("نام کاربری پشتیبان:", self.user_var, None),
            ("رمز عبور:", self.pass_var, "*"),
        ):
            tk.Label(self.login_frame, text=label, fg="#9aa7cc", bg="#131b31", font=("Segoe UI", 9)).pack(anchor="w")
            tk.Entry(self.login_frame, textvariable=var, show=show or "", bg="#0b1020", fg="#fff", insertbackground="#fff", relief="flat").pack(
                fill="x", ipady=7, pady=(3, 12)
            )

        self.login_err = tk.Label(self.login_frame, text="", fg="#ff8a95", bg="#131b31", font=("Segoe UI", 9))
        self.login_err.pack(pady=(0, 8))

        tk.Button(
            self.login_frame,
            text="ورود به سیستم",
            command=self._do_login,
            bg="#4f7cff",
            fg="#fff",
            relief="flat",
            font=("Segoe UI", 11, "bold"),
            pady=8,
        ).pack(fill="x")

    def _do_login(self):
        self.login_err.config(text="در حال ورود...")
        self.root.update_idletasks()
        res = http_login(self.server_var.get().strip(), self.user_var.get().strip(), self.pass_var.get())
        if not res.get("ok"):
            self.login_err.config(text=res.get("message", "خطا در ورود"))
            return

        self.login_frame.destroy()
        self._build_dashboard(res["user"]["username"], res["token"])

    def _build_dashboard(self, username: str, token: str):
        self.dash_frame = tk.Frame(self.root, bg="#0b1020", padx=20, pady=16)
        self.dash_frame.pack(fill="both", expand=True)

        top = tk.Frame(self.dash_frame, bg="#0b1020")
        top.pack(fill="x", pady=(0, 12))
        tk.Label(top, text=f"پشتیبان: {username}", fg="#4ade80", bg="#0b1020", font=("Segoe UI", 12, "bold")).pack(side="left")
        tk.Button(top, text="بروزرسانی لیست", command=lambda: self.client and self.client.refresh_agents(), bg="#1b2544", fg="#fff", relief="flat", padx=10).pack(side="right")

        conn_card = tk.Frame(self.dash_frame, bg="#131b31", padx=14, pady=12, highlightbackground="#2a3763", highlightthickness=1)
        conn_card.pack(fill="x", pady=(0, 12))

        row = tk.Frame(conn_card, bg="#131b31")
        row.pack(fill="x")
        tk.Label(row, text="شماره ۹ رقمی:", fg="#9aa7cc", bg="#131b31").pack(side="left")
        tk.Entry(row, textvariable=self.target_id_var, width=16, bg="#0b1020", fg="#fff", insertbackground="#fff", font=("Consolas", 12)).pack(side="left", padx=8, ipady=4)
        tk.Label(row, text="پین (اختیاری):", fg="#9aa7cc", bg="#131b31").pack(side="left")
        tk.Entry(row, textvariable=self.pin_var, width=10, show="*", bg="#0b1020", fg="#fff", insertbackground="#fff").pack(side="left", padx=8, ipady=4)
        tk.Button(row, text="اتصال P2P", command=self._connect_clicked, bg="#4f7cff", fg="#fff", relief="flat", padx=14, pady=5).pack(side="right")

        self.dash_status = tk.Label(self.dash_frame, text="آماده اتصال", fg="#93c5fd", bg="#0b1020")
        self.dash_status.pack(anchor="w", pady=(0, 6))

        cols = ("id", "hostname", "os", "p2p")
        self.agent_tree = ttk.Treeview(self.dash_frame, columns=cols, show="headings", height=11)
        for col, title, w in (("id", "Session ID", 110), ("hostname", "Computer", 160), ("os", "OS", 140), ("p2p", "NAT", 80)):
            self.agent_tree.heading(col, text=title)
            self.agent_tree.column(col, width=w)
        self.agent_tree.pack(fill="both", expand=True)
        self.agent_tree.bind("<Double-1>", self._on_agent_double_click)

        callbacks = {
            "on_agents": lambda lst: self.root.after(0, self._populate_agents, lst),
            "on_pending": lambda _m: self.root.after(0, lambda: self.dash_status.config(text="در انتظار تایید کاربر روی سیستم مقصد...")),
            "on_rejected": lambda r: self.root.after(0, lambda: messagebox.showwarning("رد شد", r)),
            "on_error": lambda e: self.root.after(0, lambda: self.dash_status.config(text=f"خطا: {e}")),
            "on_session_started": lambda info, perms: self.root.after(0, self._open_viewer_window, info, perms),
            "on_session_closed": lambda r: self.root.after(0, self._handle_session_closed, r),
            "on_mode": lambda m, addr: self.root.after(0, self._update_mode_badge, m, addr),
            "on_rtt": lambda rtt: self.root.after(0, self._update_rtt_badge, rtt),
            "on_frame": lambda img, sz: self.root.after(0, self._render_frame, img, sz),
            "on_fs_list": lambda m: self.root.after(0, self._populate_file_tree, m),
            "on_transfer_progress": lambda tid, got, tot: self.root.after(0, self._update_transfer_progress, tid, got, tot),
            "on_transfer_status": lambda tid, msg: self.root.after(0, lambda: self.transfer_status_var.set(msg)),
        }

        self.client = ControllerSessionClient(self.server_var.get().strip(), token, username, callbacks)
        threading.Thread(target=lambda: asyncio.run(self.client.run_async()), daemon=True).start()

    def _populate_agents(self, agents: List[Dict[str, Any]]):
        for item in self.agent_tree.get_children():
            self.agent_tree.delete(item)
        for a in agents:
            p2p = "P2P Ready" if a.get("hasP2pEndpoint") else "Relay"
            self.agent_tree.insert("", "end", values=(a["id"], a["hostname"], a["os"], p2p))

    def _on_agent_double_click(self, _event):
        sel = self.agent_tree.selection()
        if not sel:
            return
        vals = self.agent_tree.item(sel[0], "values")
        if vals:
            self.target_id_var.set(str(vals[0]))
            self._connect_clicked()

    def _connect_clicked(self):
        if not self.client:
            return
        tid = self.target_id_var.get().strip()
        if not tid:
            return
        self.client.request_session(tid, self.pin_var.get().strip())

    def _open_viewer_window(self, agent_info: Dict[str, Any], permissions: Dict[str, bool]):
        if self.viewer_win and self.viewer_win.winfo_exists():
            self.viewer_win.destroy()

        self.dash_status.config(text="متصل!")
        self.viewer_win = tk.Toplevel(self.root)
        self.viewer_win.title(f"NewRDP — {agent_info.get('hostname')} ({agent_info.get('id')})")
        self.viewer_win.geometry("1120x700")
        self.viewer_win.configure(bg="#05070d")

        bar = tk.Frame(self.viewer_win, bg="#131b31", padx=10, pady=6)
        bar.pack(fill="x")

        self.mode_label = tk.Label(bar, text="P2P Handshake...", fg="#facc15", bg="#131b31", font=("Consolas", 10, "bold"))
        self.mode_label.pack(side="left", padx=(0, 10))
        self.metrics_label = tk.Label(bar, text="0 FPS · 0 KB/s", fg="#9aa7cc", bg="#131b31", font=("Consolas", 9))
        self.metrics_label.pack(side="left")

        tk.Button(bar, text="قطع اتصال", command=self._disconnect_session, bg="#e14b5a", fg="#fff", relief="flat", padx=10).pack(side="right", padx=4)
        if permissions.get("files"):
            tk.Button(bar, text="مدیریت فایل‌ها", command=self._open_file_manager, bg="#4f7cff", fg="#fff", relief="flat", padx=10).pack(side="right", padx=4)
        tk.Button(bar, text="ارسال متن فارسی/یونیکد", command=self._open_type_text_dialog, bg="#1b2544", fg="#fff", relief="flat", padx=10).pack(side="right", padx=4)
        tk.Button(bar, text="Alt+Tab", command=lambda: self._send_combo(["Alt_L", "Tab"]), bg="#1b2544", fg="#fff", relief="flat", padx=8).pack(side="right", padx=2)
        tk.Button(bar, text="TaskMgr", command=lambda: self._send_combo(["Control_L", "Shift_L", "Escape"]), bg="#1b2544", fg="#fff", relief="flat", padx=8).pack(side="right", padx=2)

        self.canvas = tk.Canvas(self.viewer_win, bg="#05070d", highlightthickness=0)
        self.canvas.pack(fill="both", expand=True)

        self.canvas.bind("<Motion>", self._on_mouse_move)
        self.canvas.bind("<ButtonPress>", self._on_mouse_down)
        self.canvas.bind("<ButtonRelease>", self._on_mouse_up)
        self.canvas.bind("<MouseWheel>", self._on_mouse_wheel)
        self.canvas.bind("<Button-4>", lambda e: self._send_wheel(e, 1))
        self.canvas.bind("<Button-5>", lambda e: self._send_wheel(e, -1))
        self.canvas.bind("<KeyPress>", self._on_key_down)
        self.canvas.bind("<KeyRelease>", self._on_key_up)

        self.viewer_win.protocol("WM_DELETE_WINDOW", self._disconnect_session)
        self.canvas.focus_set()

        self.fps_cnt = 0
        self.bytes_cnt = 0
        self._schedule_metrics_tick()

    def _schedule_metrics_tick(self):
        if not self.viewer_win or not self.viewer_win.winfo_exists():
            return
        if self.metrics_label:
            kbps = self.bytes_cnt // 1024
            self.metrics_label.config(text=f"{self.fps_cnt} FPS · {kbps} KB/s")
        self.fps_cnt = 0
        self.bytes_cnt = 0
        self.viewer_win.after(1000, self._schedule_metrics_tick)

    def _update_mode_badge(self, mode: str, addr):
        if not self.mode_label:
            return
        if mode == "P2P":
            self.mode_label.config(text=f"P2P Direct ({addr[0]}:{addr[1]})", fg="#4ade80")
        elif mode == "RELAY":
            self.mode_label.config(text="E2EE Relay Mode", fg="#fb923c")

    def _update_rtt_badge(self, rtt_ms: int):
        if self.mode_label and self.client and self.client.transport_mode == "P2P":
            addr = self.client.transport.peer_addr
            if addr:
                self.mode_label.config(text=f"P2P Direct · {rtt_ms} ms")

    def _render_frame(self, img: Image.Image, byte_len: int):
        if not self.canvas or not self.viewer_win or not self.viewer_win.winfo_exists():
            return
        self.fps_cnt += 1
        self.bytes_cnt += byte_len

        cw = max(1, self.canvas.winfo_width())
        ch = max(1, self.canvas.winfo_height())
        iw, ih = img.size
        scale = min(cw / iw, ch / ih)
        nw = max(1, int(iw * scale))
        nh = max(1, int(ih * scale))
        ox = (cw - nw) // 2
        oy = (ch - nh) // 2
        self.img_rect = (ox, oy, nw, nh)

        resized = img.resize((nw, nh), Image.Resampling.BILINEAR)
        self.photo_ref = ImageTk.PhotoImage(resized)
        self.canvas.delete("all")
        self.canvas.create_image(ox, oy, anchor="nw", image=self.photo_ref)

    def _norm_coords(self, event) -> Tuple[float, float]:
        ox, oy, nw, nh = self.img_rect
        nx = min(1.0, max(0.0, (event.x - ox) / max(1, nw)))
        ny = min(1.0, max(0.0, (event.y - oy) / max(1, nh)))
        return round(nx, 4), round(ny, 4)

    @staticmethod
    def _btn_name(num: int) -> str:
        if num == 3:
            return "right"
        if num == 2:
            return "middle"
        return "left"

    def _on_mouse_move(self, event):
        if not self.client:
            return
        now = time.monotonic()
        if now - self.last_move_ts < 0.02:
            return
        self.last_move_ts = now
        x, y = self._norm_coords(event)
        self.client.transport.send_json({"type": "mouse_move", "x": x, "y": y}, reliable=False)

    def _on_mouse_down(self, event):
        if not self.client:
            return
        self.canvas.focus_set()
        x, y = self._norm_coords(event)
        self.client.transport.send_json({"type": "mouse_down", "x": x, "y": y, "button": self._btn_name(event.num)})

    def _on_mouse_up(self, event):
        if not self.client:
            return
        x, y = self._norm_coords(event)
        self.client.transport.send_json({"type": "mouse_up", "x": x, "y": y, "button": self._btn_name(event.num)})

    def _on_mouse_wheel(self, event):
        delta = 1 if event.delta > 0 else -1
        self._send_wheel(event, delta)

    def _send_wheel(self, event, delta_y: int):
        if not self.client:
            return
        x, y = self._norm_coords(event)
        self.client.transport.send_json({"type": "mouse_wheel", "x": x, "y": y, "deltaX": 0, "deltaY": delta_y})

    def _on_key_down(self, event):
        if not self.client:
            return
        self.client.transport.send_json({"type": "key_down", "keysym": event.keysym, "char": event.char})
        return "break"

    def _on_key_up(self, event):
        if not self.client:
            return
        self.client.transport.send_json({"type": "key_up", "keysym": event.keysym, "char": event.char})
        return "break"

    def _send_combo(self, keys: List[str]):
        if self.client:
            self.client.transport.send_json({"type": "key_combo", "keys": keys})
        if self.canvas:
            self.canvas.focus_set()

    def _open_type_text_dialog(self):
        dlg = tk.Toplevel(self.viewer_win)
        dlg.title("ارسال متن مستقیم (فارسی/یونیکد)")
        dlg.geometry("360x160")
        dlg.configure(bg="#131b31")
        txt = tk.Text(dlg, height=4, bg="#0b1020", fg="#fff", insertbackground="#fff")
        txt.pack(fill="both", expand=True, padx=12, pady=12)

        def send():
            val = txt.get("1.0", "end-1c")
            if val and self.client:
                self.client.transport.send_json({"type": "type_text", "text": val})
            dlg.destroy()

        tk.Button(dlg, text="تایپ در سیستم مقصد", command=send, bg="#4f7cff", fg="#fff", relief="flat", pady=5).pack(pady=(0, 10))

    def _open_file_manager(self):
        if self.file_win and self.file_win.winfo_exists():
            self.file_win.lift()
            return

        self.file_win = tk.Toplevel(self.viewer_win)
        self.file_win.title("مدیریت فایل راه دور (P2P / E2EE)")
        self.file_win.geometry("640x440")
        self.file_win.configure(bg="#0b1020")

        top = tk.Frame(self.file_win, bg="#131b31", padx=10, pady=8)
        top.pack(fill="x")
        tk.Entry(top, textvariable=self.remote_dir_var, bg="#0b1020", fg="#fff", insertbackground="#fff").pack(side="left", fill="x", expand=True, padx=(0, 8))
        tk.Button(top, text="برو", command=lambda: self.client.transport.send_json({"type": "fs_list", "path": self.remote_dir_var.get()}), bg="#1b2544", fg="#fff", relief="flat").pack(side="left", padx=2)
        tk.Button(top, text="آپلود فایل به این پوشه", command=self._upload_file_action, bg="#22c55e", fg="#fff", relief="flat").pack(side="right", padx=4)
        tk.Button(top, text="دانلود فایل انتخابی", command=self._download_file_action, bg="#4f7cff", fg="#fff", relief="flat").pack(side="right", padx=4)

        self.file_tree = ttk.Treeview(self.file_win, columns=("name", "type", "size"), show="headings")
        for c, t, w in (("name", "Name", 340), ("type", "Type", 80), ("size", "Size (bytes)", 120)):
            self.file_tree.heading(c, text=t)
            self.file_tree.column(c, width=w)
        self.file_tree.pack(fill="both", expand=True, padx=10, pady=8)
        self.file_tree.bind("<Double-1>", self._on_file_double_click)

        tk.Label(self.file_win, textvariable=self.transfer_status_var, fg="#93c5fd", bg="#0b1020").pack(anchor="w", padx=12, pady=(0, 8))
        self.client.transport.send_json({"type": "fs_list", "path": ""})

    def _populate_file_tree(self, msg: Dict[str, Any]):
        if not self.file_tree:
            return
        self.remote_dir_var.set(msg.get("path", ""))
        for item in self.file_tree.get_children():
            self.file_tree.delete(item)
        parent = msg.get("parent")
        if parent and parent != msg.get("path"):
            self.file_tree.insert("", "end", values=("..", "DIR", ""))
        for entry in msg.get("entries", []):
            kind = "DIR" if entry["isDir"] else "FILE"
            sz = "" if entry["isDir"] else str(entry["size"])
            self.file_tree.insert("", "end", values=(entry["name"], kind, sz))

    def _on_file_double_click(self, _event):
        sel = self.file_tree.selection()
        if not sel:
            return
        name, kind, _ = self.file_tree.item(sel[0], "values")
        if kind != "DIR":
            return
        curr = self.remote_dir_var.get()
        next_path = str(Path(curr).parent) if name == ".." else str(Path(curr) / name)
        self.client.transport.send_json({"type": "fs_list", "path": next_path})

    def _download_file_action(self):
        sel = self.file_tree.selection()
        if not sel:
            return
        name, kind, _ = self.file_tree.item(sel[0], "values")
        if kind != "FILE":
            return
        save_to = filedialog.asksaveasfilename(initialfile=name)
        if not save_to:
            return
        remote_path = str(Path(self.remote_dir_var.get()) / name)
        self.transfer_status_var.set(f"در حال دانلود {name}...")
        self.client.start_download(remote_path, Path(save_to))

    def _upload_file_action(self):
        local_path = filedialog.askopenfilename()
        if not local_path:
            return
        p = Path(local_path)
        self.transfer_status_var.set(f"در حال آپلود {p.name}...")
        self.client.start_upload(p, self.remote_dir_var.get())

    def _update_transfer_progress(self, _tid: str, got: int, total: int):
        pct = int((got / total) * 100) if total else 0
        self.transfer_status_var.set(f"در حال انتقال... {got // 1024} / {total // 1024} KB ({pct}%)")

    def _disconnect_session(self):
        if self.client:
            self.client.close_session()
        if self.viewer_win and self.viewer_win.winfo_exists():
            self.viewer_win.destroy()
        self.dash_status.config(text="اتصال بسته شد")

    def _handle_session_closed(self, reason: str):
        if self.viewer_win and self.viewer_win.winfo_exists():
            self.viewer_win.destroy()
        self.dash_status.config(text=f"جلسه پایان یافت: {reason}")

    def _on_app_close(self):
        if self.client:
            self.client.stop_event.set()
            self.client.transport.close()
        self.root.destroy()

    def run(self):
        self.root.mainloop()


def main():
    parser = argparse.ArgumentParser(description="NewRDP v2 Desktop Controller")
    parser.add_argument("--server", default=os.environ.get("NEWRDP_SERVER", "http://localhost:8080"))
    args = parser.parse_args()
    ControllerGUI(args.server).run()


if __name__ == "__main__":
    main()
