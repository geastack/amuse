"""Bounded A/V queues on one startup clock; callers own the condition lock."""
from collections import deque


class PlaybackBuffer:
    def __init__(self, delay: float = 0.3, video_lead: float = 0.0,
                 audio_lead: float = 0.0):
        if not 0 <= audio_lead <= delay:
            raise ValueError("Audio transport lead must fit within startup delay")
        self.delay = delay
        self.video_lead = video_lead
        self.audio_lead = audio_lead
        self.origin: float | None = None
        self.playback_at: float | None = None
        self.audio_end: float | None = None
        self.audio: deque[tuple[float, str]] = deque()
        self.controls: deque[str] = deque()
        self.video: deque[tuple[float, tuple[int, bytes, int]]] = deque()
        self.audio_bytes = 0
        self.first_video: float | None = None

    def push_audio(self, message: str, now: float, pcm_bytes: int = 0) -> None:
        if self.audio_bytes + len(message) > 128 * 1024:
            raise ValueError("Audio bridge queue overflow")
        if pcm_bytes:
            if self.origin is None:
                self.origin = now
            # Absorb callback jitter into the reservoir instead of reproducing
            # its gaps at the speaker. A gap longer than the reservoir is a
            # discontinuity (including a later turn), so resume on wall time.
            timestamp = self.audio_end
            if timestamp is None or now - timestamp > self.delay:
                timestamp = now
            self.audio_end = timestamp + pcm_bytes / 32000
            self.audio.append((timestamp, message))
        else:
            self.controls.append(message)
        self.audio_bytes += len(message)

    def push_video(self, frame: tuple[int, bytes, int], captured_at: float,
                   dependent: bool = False) -> None:
        if dependent and self.video:
            raise ValueError("Dependent video picture overwritten")
        if self.first_video is None:
            self.first_video = captured_at
        self.video.append((captured_at, frame))
        # 32 JPEGs is a bounded startup reservoir, not an accumulating live
        # backlog. Only independently decoded pictures may be replaced.
        if len(self.video) > 32:
            self.video.popleft()

    def arm(self, now: float, ready: bool) -> None:
        if self.playback_at is None and ready and self.video:
            # An idle avatar can send video without speech. Start that stream;
            # later audio joins this same clock rather than blocking the cover.
            if self.origin is None:
                self.origin = self.first_video
            self.playback_at = now + self.delay

    def due(self, timestamp: float, video: bool = False) -> float | None:
        if self.playback_at is None or self.origin is None:
            return None
        if self.delay == 0 and self.video_lead == 0 and self.audio_lead == 0:
            # Immediate delivery also bypasses PCM burst pacing and timestamp
            # rebasing: neither a late connection nor queued idle video adds
            # a hidden hold. The speaker consumes samples at their real rate.
            return self.playback_at
        # A video track appearing late still has a first picture at startup.
        # For tracks already running, retain their callback-time relation to PCM.
        origin = max(self.origin, self.first_video) if video else self.origin
        # Adjust delivery without changing source timestamps or playback rate.
        # A negative lead delays video relative to the audio deadline.
        # Send PCM ahead so its jitter reservoir exists AFTER the network,
        # on the device. Its native start gate restores the shared deadline.
        lead = self.video_lead if video else self.audio_lead
        return self.playback_at - lead + max(0.0, timestamp - origin)

    def audio_wait(self, now: float) -> float:
        if self.controls:
            return 0.0
        due = self.due(self.audio[0][0]) if self.audio else None
        return max(0.0, due - now) if due is not None else 1.0

    def take_audio(self, now: float) -> str | None:
        if self.controls:
            message = self.controls.popleft()
        elif self.audio and self.audio_wait(now) == 0:
            _, message = self.audio.popleft()
        else:
            return None
        self.audio_bytes -= len(message)
        return message

    def video_wait(self, now: float) -> float:
        due = self.due(self.video[0][0], video=True) if self.video else None
        return max(0.0, due - now) if due is not None else 1.0

    def take_video(self, now: float, dependent: bool = False) -> tuple[int, bytes, int] | None:
        result = None
        while self.video and self.video_wait(now) == 0:
            _, result = self.video.popleft()
            if dependent:
                break
        return result

    def clear(self) -> None:
        self.audio.clear()
        self.controls.clear()
        self.video.clear()
        self.audio_bytes = 0
