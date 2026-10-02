"""CoreAudio microphone recording with sample offsets and overflow evidence."""
from __future__ import annotations

import json
import queue
import threading
import time
import wave
from pathlib import Path

import sounddevice as sd


class AcousticRecording:
    def __init__(self, prefix: str, device: str):
        self.prefix = prefix
        self.pending = queue.SimpleQueue()
        self.worker = threading.Thread(target=self.write, name="acoustic-recording", daemon=True)
        self.offset = 0
        self.statuses: list[str] = []
        self.stream = sd.RawInputStream(
            device=device, samplerate=48000, channels=1, dtype="int16",
            blocksize=480, callback=self.capture,
        )

    def capture(self, data, frames, clock, status) -> None:
        self.pending.put((bytes(data), {
            "monotonic": time.monotonic(), "adc_time": clock.inputBufferAdcTime,
            "current_time": clock.currentTime, "sample_offset": self.offset,
            "frames": frames, "status": str(status),
        }))
        self.offset += frames
        if status:
            self.statuses.append(str(status))

    def start(self) -> None:
        self.worker.start()
        self.stream.start()

    def close(self) -> None:
        self.stream.stop()
        self.stream.close()
        self.pending.put(None)
        self.worker.join(timeout=5)

    def write(self) -> None:
        with wave.open(self.prefix + ".wav", "wb") as output, \
                Path(self.prefix + "-microphone.jsonl").open("x") as events:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(48000)
            while True:
                item = self.pending.get()
                if item is None:
                    break
                data, metadata = item
                output.writeframesraw(data)
                events.write(json.dumps(metadata) + "\n")
