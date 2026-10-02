"""Keep microphone publication silent through the first delivered greeting."""
from array import array


class OpeningMicrophoneGate:
    def __init__(self):
        self.heard_speech = False
        self.quiet_samples = 0
        self.complete = False

    def delivered(self, pcm: bytes) -> bool:
        """Return true once, after one second of delivered quiet PCM.

        Count samples, not wall time: a stalled sender cannot open the mic.
        Normal pauses reset when speech resumes. The trailing second also
        covers the device's 140 ms reservoir and speaker DMA tail.
        """
        if self.complete:
            return False
        samples = array("h")
        samples.frombytes(pcm)
        if max((abs(sample) for sample in samples), default=0) >= 128:
            self.heard_speech = True
            self.quiet_samples = 0
        elif self.heard_speech:
            self.quiet_samples += len(samples)
            if self.quiet_samples >= 16000:
                self.complete = True
                return True
        return False

    def microphone(self, pcm: bytes) -> bytes:
        return pcm if self.complete else bytes(len(pcm))
