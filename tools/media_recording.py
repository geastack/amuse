"""Session-long audio/events with bounded raw video; writes stay off callbacks."""
from __future__ import annotations

import base64
import json
import logging
import queue
import threading
import time
import wave
from pathlib import Path


class MediaRecording:
    def __init__(self, prefix: Path, seconds: float = 45):
        self.prefix = prefix
        self.started = time.monotonic()
        self.seconds = seconds
        self.closed = False
        self.lock = threading.Lock()
        self.pending = queue.SimpleQueue()
        self.worker = threading.Thread(target=self.write, name="media-recording", daemon=True)
        self.worker.start()

    def record(self, stream: str, payload: bytes | dict, captured_at: float,
               **metadata) -> None:
        if stream == "source-video" and captured_at - self.started > self.seconds:
            return
        with self.lock:
            if not self.closed:
                self.pending.put((stream, payload, captured_at, metadata))

    def close(self) -> None:
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self.pending.put(None)
        self.worker.join(timeout=5)

    def write(self) -> None:
        files = {}
        offsets = {}
        try:
            with Path(str(self.prefix) + "-events.jsonl").open("x") as events:
                events.write(json.dumps({"stream": "clock", "monotonic": self.started,
                                         "wall_time": time.time()}) + "\n")
                while True:
                    item = self.pending.get()
                    if item is None:
                        break
                    stream, payload, captured_at, metadata = item
                    # Parse transport JSON on this disk worker, never the sender.
                    if stream == "sent":
                        message = json.loads(payload)
                        if "pcm" in message:
                            stream, payload = "sent-pcm", base64.b64decode(message["pcm"])
                        else:
                            stream, payload = "sent-event", message
                    entry = {"stream": stream, "monotonic": captured_at,
                             "elapsed": captured_at - self.started, **metadata}
                    if isinstance(payload, bytes):
                        if stream not in files:
                            suffix = ".wav" if stream.endswith("pcm") else ".rgb"
                            path = Path(str(self.prefix) + "-" + stream + suffix)
                            if suffix == ".wav":
                                output = wave.open(str(path), "wb")
                                output.setnchannels(1)
                                output.setsampwidth(2)
                                output.setframerate(16000)
                            else:
                                output = path.open("xb")
                            files[stream] = output
                            offsets[stream] = 0
                        output = files[stream]
                        if stream.endswith("pcm"):
                            output.writeframesraw(payload)
                        else:
                            output.write(payload)
                        entry.update(offset=offsets[stream], bytes=len(payload))
                        offsets[stream] += len(payload)
                    else:
                        entry["data"] = payload
                    events.write(json.dumps(entry, separators=(",", ":")) + "\n")
        except Exception:
            logging.getLogger("video-bridge").exception("Diagnostic recording failed")
        finally:
            for output in files.values():
                output.close()
            logging.getLogger("video-bridge").info("Media recording saved: %s", self.prefix)
