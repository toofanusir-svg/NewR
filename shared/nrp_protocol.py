"""
NRP2 — NewRDP v2 End-to-End Encrypted P2P & Relay Protocol
- X25519 + XSalsa20-Poly1305 (PyNaCl Box) E2EE
- STUN-like UDP endpoint probing + Simultaneous UDP Hole Punching
- Ordered reliable channel (input clicks/keys, clipboard, file transfer)
- Latest-wins unreliable video channel (delta tiles & keyframes)
- Seamless Relay fallback over WebSocket when Symmetric NAT blocks UDP P2P
"""

import base64
import json
import socket
import struct
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

from nacl.public import Box, PrivateKey, PublicKey

MAGIC = b"N2"
PKT_PUNCH = 1
PKT_PUNCH_ACK = 2
PKT_DATA = 3
PKT_ACK = 4
PKT_PING = 5
PKT_PONG = 6

CH_RELIABLE = 0
CH_VIDEO = 1
CH_UNRELIABLE = 2

# Message types inside decrypted NRP2 envelope
MSG_JSON = 1
MSG_VIDEO_FRAME = 2
MSG_FILE_CHUNK = 3

MTU_CHUNK_SIZE = 1100
PUNCH_TIMEOUT_SEC = 3.0
RELIABLE_RETRY_SEC = 0.08
RELIABLE_MAX_RETRIES = 40

# Header: magic(2s) kind(B) channel(B) seq(I) frag_idx(H) frag_cnt(H) = 12 bytes
HDR_FMT = ">2sBBIHH"
HDR_SIZE = struct.calcsize(HDR_FMT)


def discover_local_endpoints(udp_port: int) -> List[Dict[str, Any]]:
    endpoints = []
    seen = set()

    # Primary outbound interface IP
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        if ip and not ip.startswith("127."):
            seen.add(ip)
            endpoints.append({"ip": ip, "port": udp_port})
    except Exception:
        pass

    # Additional host interface IPs
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and ip not in seen:
                seen.add(ip)
                endpoints.append({"ip": ip, "port": udp_port})
    except Exception:
        pass

    return endpoints


class PeerCrypto:
    def __init__(self):
        self.private_key = PrivateKey.generate()
        self.public_b64 = base64.b64encode(bytes(self.private_key.public_key)).decode("ascii")
        self._box: Optional[Box] = None

    def set_peer_public_key(self, peer_b64: str):
        peer_raw = base64.b64decode(peer_b64.encode("ascii"))
        self._box = Box(self.private_key, PublicKey(peer_raw))

    def encrypt(self, raw: bytes) -> bytes:
        if not self._box:
            raise RuntimeError("Peer public key not initialized")
        return bytes(self._box.encrypt(raw))

    def decrypt(self, ciphertext: bytes) -> bytes:
        if not self._box:
            raise RuntimeError("Peer public key not initialized")
        return bytes(self._box.decrypt(ciphertext))


def encode_envelope(msg_kind: int, payload: bytes) -> bytes:
    return struct.pack(">B", msg_kind) + payload


def decode_envelope(raw: bytes) -> Tuple[int, bytes]:
    if not raw:
        raise ValueError("Empty NRP2 envelope")
    return raw[0], raw[1:]


class NRP2Transport:
    """
    Manages a local UDP socket for STUN probing & P2P hole punching,
    and falls back cleanly to a provided relay send callback if UDP fails.
    """

    def __init__(
        self,
        on_message: Callable[[int, bytes], None],
        on_mode_change: Optional[Callable[[str, Optional[Tuple[str, int]]], None]] = None,
        on_rtt_update: Optional[Callable[[int], None]] = None,
    ):
        self.on_message = on_message
        self.on_mode_change = on_mode_change
        self.on_rtt_update = on_rtt_update

        self.crypto = PeerCrypto()
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("0.0.0.0", 0))
        self.sock.settimeout(0.2)
        self.local_port = self.sock.getsockname()[1]

        self.session_id: Optional[str] = None
        self.relay_send_fn: Optional[Callable[[bytes], None]] = None
        self.relay_fallback_notify_fn: Optional[Callable[[], None]] = None

        self.mode = "IDLE"  # IDLE | PUNCHING | P2P | RELAY
        self.peer_addr: Optional[Tuple[str, int]] = None
        self.candidate_addrs: List[Tuple[str, int]] = []
        self.rtt_ms = 0

        self._stop = threading.Event()
        self._session_lock = threading.Lock()
        self._send_seq_reliable = 1
        self._send_seq_video = 1
        self._send_seq_unreliable = 1

        # Reliable channel state
        self._unacked: Dict[int, Dict[str, Any]] = {}
        self._unacked_lock = threading.Lock()
        self._expected_seq = 1
        self._reorder_buf: Dict[int, bytes] = {}
        self._reliable_frags: Dict[int, Dict[int, bytes]] = {}
        self._reliable_frag_cnts: Dict[int, int] = {}

        # Video channel reassembly (latest-wins)
        self._video_frags: Dict[int, Dict[str, Any]] = {}
        self._last_delivered_video_seq = 0

        # Probe state
        self._probe_event = threading.Event()
        self._public_endpoint: Optional[Tuple[str, int]] = None

        self._recv_thread = threading.Thread(target=self._udp_recv_loop, daemon=True)
        self._retry_thread = threading.Thread(target=self._maintenance_loop, daemon=True)
        self._recv_thread.start()
        self._retry_thread.start()

    def get_local_endpoints(self) -> List[Dict[str, Any]]:
        return discover_local_endpoints(self.local_port)

    def probe_server(self, server_host: str, udp_port: int, probe_token: str, timeout: float = 2.0) -> Optional[Tuple[str, int]]:
        self._probe_event.clear()
        self._public_endpoint = None
        try:
            server_ip = socket.gethostbyname(server_host)
        except Exception:
            return None

        payload = json.dumps({"type": "probe", "token": probe_token}).encode("utf-8")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not self._stop.is_set():
            try:
                self.sock.sendto(payload, (server_ip, udp_port))
            except Exception:
                pass
            if self._probe_event.wait(0.35):
                return self._public_endpoint
        return self._public_endpoint

    def start_session(
        self,
        session_id: str,
        peer_pub_key: str,
        peer_public_endpoint: Optional[Dict[str, Any]],
        peer_local_endpoints: Optional[List[Dict[str, Any]]],
        relay_send_fn: Callable[[bytes], None],
        relay_fallback_notify_fn: Optional[Callable[[], None]] = None,
    ):
        with self._session_lock:
            self.reset_session_state()
            self.session_id = session_id
            self.relay_send_fn = relay_send_fn
            self.relay_fallback_notify_fn = relay_fallback_notify_fn
            self.crypto.set_peer_public_key(peer_pub_key)

            addrs: List[Tuple[str, int]] = []
            seen = set()
            for ep in (peer_local_endpoints or []):
                ip, port = ep.get("ip"), ep.get("port")
                if ip and port and (ip, int(port)) not in seen:
                    seen.add((ip, int(port)))
                    addrs.append((ip, int(port)))
            if peer_public_endpoint and peer_public_endpoint.get("ip") and peer_public_endpoint.get("port"):
                ep_pair = (peer_public_endpoint["ip"], int(peer_public_endpoint["port"]))
                if ep_pair not in seen:
                    seen.add(ep_pair)
                    addrs.append(ep_pair)

            self.candidate_addrs = addrs
            self.mode = "PUNCHING" if addrs else "RELAY"

        if self.mode == "RELAY":
            self._notify_mode("RELAY", None)
            if self.relay_fallback_notify_fn:
                self.relay_fallback_notify_fn()
        else:
            threading.Thread(target=self._hole_punch_worker, args=(session_id,), daemon=True).start()

    def force_relay_mode(self):
        with self._session_lock:
            if self.mode in ("IDLE", "RELAY"):
                return
            self.mode = "RELAY"
            self.peer_addr = None
        self._notify_mode("RELAY", None)

    def reset_session_state(self):
        self.session_id = None
        self.mode = "IDLE"
        self.peer_addr = None
        self.candidate_addrs = []
        self._send_seq_reliable = 1
        self._send_seq_video = 1
        self._send_seq_unreliable = 1
        self._expected_seq = 1
        self._reorder_buf.clear()
        self._reliable_frags.clear()
        self._reliable_frag_cnts.clear()
        self._video_frags.clear()
        self._last_delivered_video_seq = 0
        with self._unacked_lock:
            self._unacked.clear()

    def _notify_mode(self, mode: str, addr: Optional[Tuple[str, int]]):
        if self.on_mode_change:
            try:
                self.on_mode_change(mode, addr)
            except Exception:
                pass

    def _hole_punch_worker(self, expected_sid: str):
        punch_payload = self.crypto.encrypt(json.dumps({"t": "punch", "sid": expected_sid}).encode("utf-8"))
        pkt = struct.pack(HDR_FMT, MAGIC, PKT_PUNCH, CH_UNRELIABLE, 0, 0, 1) + punch_payload

        deadline = time.monotonic() + PUNCH_TIMEOUT_SEC
        while time.monotonic() < deadline and not self._stop.is_set():
            with self._session_lock:
                if self.session_id != expected_sid or self.mode != "PUNCHING":
                    return
                addrs = list(self.candidate_addrs)

            for addr in addrs:
                try:
                    self.sock.sendto(pkt, addr)
                except Exception:
                    pass
            time.sleep(0.09)

        with self._session_lock:
            if self.session_id == expected_sid and self.mode == "PUNCHING":
                self.mode = "RELAY"
                should_notify = True
            else:
                should_notify = False

        if should_notify:
            self._notify_mode("RELAY", None)
            if self.relay_fallback_notify_fn:
                self.relay_fallback_notify_fn()

    def send_json(self, obj: Dict[str, Any], reliable: bool = True):
        raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        self.send_payload(MSG_JSON, raw, reliable=reliable)

    def send_video_frame(self, frame_bytes: bytes):
        self.send_payload(MSG_VIDEO_FRAME, frame_bytes, reliable=False, channel=CH_VIDEO)

    def send_file_chunk(self, meta_and_bytes: bytes):
        self.send_payload(MSG_FILE_CHUNK, meta_and_bytes, reliable=True)

    def send_payload(self, msg_kind: int, payload: bytes, reliable: bool = True, channel: Optional[int] = None):
        if self.mode == "IDLE" or not self.session_id:
            return

        envelope = encode_envelope(msg_kind, payload)
        encrypted = self.crypto.encrypt(envelope)

        if self.mode == "RELAY" or self.peer_addr is None:
            if self.relay_send_fn and self.session_id:
                sid_bytes = self.session_id.encode("utf-8")
                seq = self._next_seq(CH_RELIABLE if reliable else (channel or CH_VIDEO))
                # Relay sends single unfragmented encrypted packet
                pkt = struct.pack(HDR_FMT, MAGIC, PKT_DATA, CH_RELIABLE if reliable else CH_VIDEO, seq, 0, 1) + encrypted
                frame = struct.pack(">B", len(sid_bytes)) + sid_bytes + pkt
                self.relay_send_fn(frame)
            return

        ch = CH_RELIABLE if reliable else (channel if channel is not None else CH_UNRELIABLE)
        seq = self._next_seq(ch)
        chunks = [encrypted[i : i + MTU_CHUNK_SIZE] for i in range(0, len(encrypted), MTU_CHUNK_SIZE)] or [b""]
        frag_cnt = len(chunks)

        packets = []
        for idx, chunk in enumerate(chunks):
            packets.append(struct.pack(HDR_FMT, MAGIC, PKT_DATA, ch, seq, idx, frag_cnt) + chunk)

        if ch == CH_RELIABLE:
            with self._unacked_lock:
                self._unacked[seq] = {
                    "packets": packets,
                    "sent_at": time.monotonic(),
                    "retries": 0,
                }

        addr = self.peer_addr
        if addr:
            for pkt in packets:
                try:
                    self.sock.sendto(pkt, addr)
                except Exception:
                    pass

    def _next_seq(self, ch: int) -> int:
        if ch == CH_RELIABLE:
            s = self._send_seq_reliable
            self._send_seq_reliable += 1
            return s
        if ch == CH_VIDEO:
            s = self._send_seq_video
            self._send_seq_video += 1
            return s
        s = self._send_seq_unreliable
        self._send_seq_unreliable += 1
        return s

    def handle_relay_packet(self, raw_frame: bytes):
        if len(raw_frame) < 2:
            return
        sid_len = raw_frame[0]
        if len(raw_frame) < 1 + sid_len + HDR_SIZE:
            return
        sid = raw_frame[1 : 1 + sid_len].decode("utf-8", errors="ignore")
        if sid != self.session_id:
            return
        pkt = raw_frame[1 + sid_len :]
        self._process_packet(pkt, addr=None, from_relay=True)

    def _udp_recv_loop(self):
        while not self._stop.is_set():
            try:
                data, addr = self.sock.recvfrom(65535)
            except socket.timeout:
                continue
            except Exception:
                if self._stop.is_set():
                    break
                continue

            if data.startswith(b"{"):
                try:
                    msg = json.loads(data.decode("utf-8"))
                    if msg.get("type") == "probe_ack":
                        self._public_endpoint = (msg["publicIp"], int(msg["publicPort"]))
                        self._probe_event.set()
                except Exception:
                    pass
                continue

            self._process_packet(data, addr=addr, from_relay=False)

    def _process_packet(self, data: bytes, addr: Optional[Tuple[str, int]], from_relay: bool):
        if len(data) < HDR_SIZE:
            return
        magic, kind, ch, seq, frag_idx, frag_cnt = struct.unpack(HDR_FMT, data[:HDR_SIZE])
        if magic != MAGIC:
            return
        body = data[HDR_SIZE:]

        if kind in (PKT_PUNCH, PKT_PUNCH_ACK) and not from_relay and addr is not None:
            try:
                info = json.loads(self.crypto.decrypt(body).decode("utf-8"))
            except Exception:
                return
            if info.get("sid") != self.session_id:
                return

            if kind == PKT_PUNCH:
                ack_body = self.crypto.encrypt(json.dumps({"t": "punch_ack", "sid": self.session_id}).encode("utf-8"))
                ack_pkt = struct.pack(HDR_FMT, MAGIC, PKT_PUNCH_ACK, CH_UNRELIABLE, 0, 0, 1) + ack_body
                try:
                    self.sock.sendto(ack_pkt, addr)
                except Exception:
                    pass

            switched = False
            with self._session_lock:
                if self.mode != "P2P":
                    self.mode = "P2P"
                    self.peer_addr = addr
                    switched = True
            if switched:
                self._notify_mode("P2P", addr)
            return

        if kind == PKT_ACK:
            with self._unacked_lock:
                self._unacked.pop(seq, None)
            return

        if kind == PKT_PING and addr is not None:
            pong = struct.pack(HDR_FMT, MAGIC, PKT_PONG, CH_UNRELIABLE, seq, 0, 1) + body
            try:
                self.sock.sendto(pong, addr)
            except Exception:
                pass
            return

        if kind == PKT_PONG:
            try:
                ts_ms = struct.unpack(">Q", body[:8])[0]
                rtt = max(1, int(time.time() * 1000) - ts_ms)
                self.rtt_ms = rtt
                if self.on_rtt_update:
                    self.on_rtt_update(rtt)
            except Exception:
                pass
            return

        if kind != PKT_DATA:
            return

        if ch == CH_RELIABLE and not from_relay:
            self._handle_reliable_fragment(seq, frag_idx, frag_cnt, body, addr)
            return

        if ch == CH_RELIABLE and from_relay:
            # Relay packets are unfragmented and already ordered over TCP
            try:
                plaintext = self.crypto.decrypt(body)
                msg_kind, payload = decode_envelope(plaintext)
                self.on_message(msg_kind, payload)
            except Exception:
                pass
            return

        if ch == CH_VIDEO:
            if frag_cnt == 1:
                try:
                    plaintext = self.crypto.decrypt(body)
                    msg_kind, payload = decode_envelope(plaintext)
                    if seq > self._last_delivered_video_seq or from_relay:
                        self._last_delivered_video_seq = seq
                        self.on_message(msg_kind, payload)
                except Exception:
                    pass
                return

            bucket = self._video_frags.setdefault(seq, {"cnt": frag_cnt, "parts": {}, "ts": time.monotonic()})
            bucket["parts"][frag_idx] = body
            if len(bucket["parts"]) == bucket["cnt"]:
                full_ct = b"".join(bucket["parts"][i] for i in range(bucket["cnt"]))
                del self._video_frags[seq]
                # Drop older incomplete video frames
                for old_seq in [k for k in self._video_frags if k < seq]:
                    del self._video_frags[old_seq]
                if seq > self._last_delivered_video_seq:
                    self._last_delivered_video_seq = seq
                    try:
                        plaintext = self.crypto.decrypt(full_ct)
                        msg_kind, payload = decode_envelope(plaintext)
                        self.on_message(msg_kind, payload)
                    except Exception:
                        pass

    def _handle_reliable_fragment(
        self, seq: int, frag_idx: int, frag_cnt: int, body: bytes, addr: Optional[Tuple[str, int]]
    ):
        if seq < self._expected_seq:
            self._send_ack(seq, addr)
            return

        if frag_cnt > 1:
            parts = self._reliable_frags.setdefault(seq, {})
            parts[frag_idx] = body
            self._reliable_frag_cnts[seq] = frag_cnt
            if len(parts) < frag_cnt:
                return
            full_ct = b"".join(parts[i] for i in range(frag_cnt))
            del self._reliable_frags[seq]
            del self._reliable_frag_cnts[seq]
        else:
            full_ct = body

        self._send_ack(seq, addr)

        if seq == self._expected_seq:
            self._deliver_decrypted(full_ct)
            self._expected_seq += 1
            while self._expected_seq in self._reorder_buf:
                queued_ct = self._reorder_buf.pop(self._expected_seq)
                self._deliver_decrypted(queued_ct)
                self._expected_seq += 1
        elif seq > self._expected_seq:
            self._reorder_buf[seq] = full_ct

    def _send_ack(self, seq: int, addr: Optional[Tuple[str, int]]):
        if not addr:
            return
        ack = struct.pack(HDR_FMT, MAGIC, PKT_ACK, CH_RELIABLE, seq, 0, 1)
        try:
            self.sock.sendto(ack, addr)
        except Exception:
            pass

    def _deliver_decrypted(self, full_ct: bytes):
        try:
            plaintext = self.crypto.decrypt(full_ct)
            msg_kind, payload = decode_envelope(plaintext)
            self.on_message(msg_kind, payload)
        except Exception:
            pass

    def _maintenance_loop(self):
        last_ping = 0.0
        while not self._stop.is_set():
            now = time.monotonic()

            # Retransmit unacked reliable packets in P2P mode
            if self.mode == "P2P" and self.peer_addr:
                to_retry = []
                to_drop = []
                with self._unacked_lock:
                    for seq, item in self._unacked.items():
                        if now - item["sent_at"] >= RELIABLE_RETRY_SEC:
                            if item["retries"] >= RELIABLE_MAX_RETRIES:
                                to_drop.append(seq)
                            else:
                                item["sent_at"] = now
                                item["retries"] += 1
                                to_retry.append(item["packets"])
                    for seq in to_drop:
                        self._unacked.pop(seq, None)

                for pkts in to_retry:
                    for pkt in pkts:
                        try:
                            self.sock.sendto(pkt, self.peer_addr)
                        except Exception:
                            pass

                # Periodic ping to keep NAT mapping open & measure RTT
                if now - last_ping >= 1.5:
                    last_ping = now
                    ts_bytes = struct.pack(">Q", int(time.time() * 1000))
                    ping_pkt = struct.pack(HDR_FMT, MAGIC, PKT_PING, CH_UNRELIABLE, 0, 0, 1) + ts_bytes
                    try:
                        self.sock.sendto(ping_pkt, self.peer_addr)
                    except Exception:
                        pass

            # Clean stale video fragment buckets older than 1s
            stale_v = [k for k, v in list(self._video_frags.items()) if now - v["ts"] > 1.0]
            for k in stale_v:
                self._video_frags.pop(k, None)

            time.sleep(0.03)

    def close(self):
        self._stop.set()
        try:
            self.sock.close()
        except Exception:
            pass
