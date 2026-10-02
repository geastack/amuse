"""Fixed or native WebRTC AGC2 gain after AEC and microphone publication gates."""
import math

import numpy as np


class MicrophoneGain:
    def __init__(self, gain_db: float = 6.0, automatic: bool = False):
        if not math.isfinite(gain_db) or not 0 <= gain_db <= 12:
            raise ValueError("Microphone gain must be between 0 and 12 dB")
        self.scale = 10 ** (gain_db / 20)
        self.processor = None
        if automatic:
            from pywebrtc_audio import AudioProcessor

            # AGC2 uses its own speech detector and noise-level estimate. Keep
            # NS and AEC off here: echo cancellation has already run upstream.
            self.processor = AudioProcessor(
                sample_rate=16000, auto_gain_control=True,
                agc_max_gain_db=24.0,
            )

    @property
    def gain_db(self) -> float:
        adaptive = self.processor.gain_db if self.processor else 0.0
        return adaptive + 20 * math.log10(self.scale)

    def apply(self, pcm: bytes) -> bytes:
        if not pcm or (self.scale == 1 and self.processor is None):
            return pcm
        samples = np.frombuffer(pcm, dtype="<i2")
        if not np.any(samples):
            # Gates run first. Never train AGC on deliberately muted packets or
            # turn their silence into output; retain gain for the next turn.
            return pcm
        if self.processor:
            samples = self.processor.process(samples)
        samples = samples.astype(np.int32)
        peak = int(np.max(np.abs(samples), initial=0))
        if not peak:
            return pcm
        # Limit each existing packet before amplification, preserving waveform
        # polarity and room for peaks rather than wrapping or hard-clipping.
        scale = min(self.scale, 30000 / peak)
        return (samples * scale).astype("<i2").tobytes()
