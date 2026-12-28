import json
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from nrp_protocol import MSG_FILE_CHUNK, MSG_JSON, MSG_VIDEO_FRAME, NRP2Transport


def run_p2p_selftest():
    agent_msgs = []
    ctrl_msgs = []
    agent_mode = threading.Event()
    ctrl_mode = threading.Event()

    agent_t = NRP2Transport(
        on_message=lambda kind, payload: agent_msgs.append((kind, payload)),
        on_mode_change=lambda mode, _addr: agent_mode.set() if mode == "P2P" else None,
    )
    ctrl_t = NRP2Transport(
        on_message=lambda kind, payload: ctrl_msgs.append((kind, payload)),
        on_mode_change=lambda mode, _addr: ctrl_mode.set() if mode == "P2P" else None,
    )

    try:
        sid = "test_session_01"
        agent_t.start_session(
            session_id=sid,
            peer_pub_key=ctrl_t.crypto.public_b64,
            peer_public_endpoint={"ip": "127.0.0.1", "port": ctrl_t.local_port},
            peer_local_endpoints=None,
            relay_send_fn=lambda _b: None,
        )
        ctrl_t.start_session(
            session_id=sid,
            peer_pub_key=agent_t.crypto.public_b64,
            peer_public_endpoint={"ip": "127.0.0.1", "port": agent_t.local_port},
            peer_local_endpoints=None,
            relay_send_fn=lambda _b: None,
        )

        assert agent_mode.wait(timeout=3.0), "Agent failed to establish P2P"
        assert ctrl_mode.wait(timeout=3.0), "Controller failed to establish P2P"

        # 1. Reliable JSON input + clipboard
        ctrl_t.send_json({"type": "clipboard_set", "text": "سلام P2P"})
        # 2. Multi-fragment reliable file chunk (> 1100B MTU)
        big_file_chunk = b"FILE_DATA_" * 2000  # 20 KB
        agent_t.send_file_chunk(big_file_chunk)
        # 3. Multi-fragment video frame (> 1100B MTU)
        big_video_frame = b"VIDEO_FRAME_" * 2500  # 30 KB
        agent_t.send_video_frame(big_video_frame)

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            if len(agent_msgs) >= 1 and len(ctrl_msgs) >= 2:
                break
            time.sleep(0.05)

        assert len(agent_msgs) == 1, f"Expected 1 message on agent, got {len(agent_msgs)}"
        assert agent_msgs[0][0] == MSG_JSON
        assert json.loads(agent_msgs[0][1].decode("utf-8"))["text"] == "سلام P2P"

        kinds = {k: p for k, p in ctrl_msgs}
        assert kinds.get(MSG_FILE_CHUNK) == big_file_chunk, "File chunk mismatch over P2P"
        assert kinds.get(MSG_VIDEO_FRAME) == big_video_frame, "Video frame mismatch over P2P"

        print("NRP2 P2P E2EE selftest PASSED (P2P hole-punch + fragmented video + file chunk + JSON)")
    finally:
        agent_t.close()
        ctrl_t.close()


if __name__ == "__main__":
    run_p2p_selftest()
