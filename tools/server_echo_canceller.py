"""Native WebRTC AEC3 using this device's actually transmitted speaker PCM."""
from collections import deque
import threading

import numpy as np


class ServerEchoCanceller:
    def __init__(self, delay_ms: int = 200):
        if not 0 <= delay_ms <= 1000:
            raise ValueError("Server AEC reference delay must be 0–1000 ms")
        from pywebrtc_audio import AudioProcessor

        self.processor = AudioProcessor(
            sample_rate=16000, echo_cancellation=True,
            noise_suppression=False, auto_gain_control=False, stream_delay_ms=0,
        )
        self.delay = delay_ms / 1000
        self.references = deque(maxlen=128)
        self.lock = threading.Lock()

    def rendered(self, pcm: bytes, sent_at: float) -> None:
        with self.lock:
            self.references.append((sent_at, pcm))

    def process(self, pcm: bytes, received_at: float) -> bytes:
        near = np.frombuffer(pcm, dtype="<i2")
        reference = None
        target = received_at - self.delay
        with self.lock:
            # Keep the nearest past packet, and future packets for the next
            # capture. Bound history even while the hardware mic is off.
            while len(self.references) > 1 and self.references[1][0] <= target:
                self.references.popleft()
            if self.references and 0 <= target - self.references[0][0] < .08:
                reference = self.references[0][1]
        far = np.zeros(len(near), dtype="<i2")
        if reference:
            samples = np.frombuffer(reference, dtype="<i2")
            count = min(len(far), len(samples))
            far[:count] = samples[:count]
        # Native processing releases the GIL and runs only on this observer's
        # microphone reader. Other devices use independent adaptive filters.
        return self.processor.process(near, far).astype("<i2", copy=False).tobytes()
