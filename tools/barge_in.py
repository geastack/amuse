"""Opt-in speaker hold driven solely by this board's post-AEC microphone."""
import numpy as np


class BargeInHold:
    def __init__(self, detector=None):
        if detector is None:
            from pywebrtc_audio import VoiceDetector
            detector = VoiceDetector(sample_rate=16000, num_channels=1)
        self.detector = detector
        self.pending = b""
        self.speech_frames = 0
        self.active = False
        self.user_seen = False
        self.response_seen = False
        self.quiet_frames = 0
        self.probability = 0.0
        self.triggers = 0
        self.reference = b""
        self.near = b""
        self.echo_correlation = 0.0
        self.confidence = .8
        self.required_frames = 8
        # VAD can classify very quiet residual speaker echo as speech. Require
        # sustained near-end level as well. Recorded own-only and overlapping
        # audio still produce false holds; this remains an opt-in experiment.
        self.minimum_rms = 1000.0
        self.microphone_rms = 0.0
        self.output_quiet_samples = 6400
        self.settling_samples = 0
        self.near_quiet_samples = 0

    def echo_match(self):
        """Reject recognizable remnants of the board's own speaker waveform."""
        near = np.frombuffer(self.near, dtype="<i2").astype(np.float64)
        far = np.frombuffer(self.reference, dtype="<i2").astype(np.float64)
        if len(near) < 2560 or len(far) < len(near) or not np.any(near):
            return 0.0
        size = 1 << (len(near) + len(far) - 1).bit_length()
        cross = np.fft.irfft(np.fft.rfft(far, size) * np.conj(np.fft.rfft(near, size)), size)
        energy = np.concatenate(([0.0], np.cumsum(far * far)))
        denominator = np.sqrt(np.sum(near * near) * np.maximum(1.0, energy[len(near):] - energy[:-len(near)]))
        return float(np.max(np.abs(cross[:len(denominator)] / denominator)))

    def microphone(self, pcm, ready, playback_recent):
        """Return true only on a new hold; never infer speech from the peer."""
        self.pending += pcm
        triggered = False
        while len(self.pending) >= 320:
            frame, self.pending = self.pending[:320], self.pending[320:]
            self.near = (self.near + frame)[-5120:]
            samples = np.frombuffer(frame, dtype="<i2")
            self.probability = float(self.detector.process(samples))
            self.microphone_rms = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))
            if self.active:
                still_speaking = self.probability >= .5 and self.microphone_rms >= self.minimum_rms / 2
                self.near_quiet_samples = (0 if still_speaking else
                                          min(8000, self.near_quiet_samples + len(samples)))
            qualified = (self.settling_samples == 0 and
                         self.probability >= self.confidence and self.microphone_rms >= self.minimum_rms)
            self.speech_frames = self.speech_frames + 1 if qualified else 0
            if ready and playback_recent and not self.active and self.speech_frames >= self.required_frames:
                if len(self.near) < 5120:
                    continue
                self.echo_correlation = self.echo_match()
                if self.echo_correlation >= .15:
                    self.speech_frames = 0
                    continue
                self.active = True
                self.user_seen = self.response_seen = False
                self.quiet_frames = 0
                self.near_quiet_samples = 0
                self.triggers += 1
                triggered = True
        return triggered

    def provider(self, message):
        if not self.active:
            return
        kind = message.get("type", message.get("event"))
        if kind == "user_transcription" and message.get("transcription", "").strip():
            self.user_seen = True
        elif kind == "agent_transcription" and self.user_seen:
            self.response_seen = True

    def rendered(self, pcm):
        """Track actually sent sound, including silence during a hold."""
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float64)
        voiced = np.sqrt(np.mean(samples * samples)) >= 200
        if voiced and self.output_quiet_samples >= 6400:
            # Echo transients up to 0.9 s after a new utterance caused false
            # holds in live captures. Keep feeding VAD/reference, but allow
            # one second for cancellation to settle after >=400 ms silence.
            self.settling_samples = 16000
        self.output_quiet_samples = 0 if voiced else min(6400, self.output_quiet_samples + len(samples))
        self.settling_samples = max(0, self.settling_samples - len(samples))
        self.reference = (self.reference + pcm)[-25600:]

    def speaker(self, pcm):
        if not self.active:
            self.rendered(pcm)
            return pcm
        silence = bytes(len(pcm))
        self.rendered(silence)
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float64)
        quiet = np.sqrt(np.mean(samples * samples)) < 200
        self.quiet_frames = self.quiet_frames + len(samples) if quiet else 0
        # Wait for a recognized user turn, its new response, and the old
        # output's quiet boundary. Never resume an ignored old monologue on
        # a timer. Stop/panic closes the entire observer when a trial fails.
        # A partial transcript (for example just the agent's name) can start
        # a reply while the caller continues. Keep that premature reply quiet
        # so the remaining question reaches recognition without new echo.
        if self.response_seen and self.quiet_frames >= 2560 and self.near_quiet_samples >= 8000:
            self.active = False
            self.speech_frames = 0
        return silence
