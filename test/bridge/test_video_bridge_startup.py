"""Exercise actual Daily PCM handling without joining a room or opening audio."""
import threading
import time
import unittest
from types import SimpleNamespace

from playback_buffer import PlaybackBuffer
from video_bridge import Observer, OpeningAudioProbe
from opening_microphone_gate import OpeningMicrophoneGate
from microphone_gain import MicrophoneGain


class StartupAudioTest(unittest.TestCase):
    def test_experiment_still_has_bounded_startup_burst(self):
        observer = SimpleNamespace(
            condition=threading.Condition(), pending=None, closed=False,
            frame=None, sequence=0, video_consumed=0, video_format="jpeg",
            diagnostic_hold_opening_video=False,
            warmup_before_publishing=False, client=None,
            opening_microphone_gate=OpeningMicrophoneGate(),
            started=time.monotonic(), last_network_report=0,
            width=16, height=16, fit="cover", background="#ffffff",
            playback=PlaybackBuffer(), experiment_video_fps=0,
            experiment_last_video_at=0.0,
        )
        encoder = threading.Thread(target=Observer.encode_frames, args=(observer,), daemon=True)
        encoder.start()
        try:
            for timestamp in (0, .6, 1.2, 2, 10):
                with observer.condition:
                    observer.pending = (b"\xff\x00\x00" * 256, 16, 16, observer.started + timestamp)
                    observer.condition.notify_all()
                    observer.condition.wait_for(lambda: observer.pending is None, timeout=.2)
            self.assertEqual(observer.sequence, 3)
            self.assertEqual(len(observer.playback.video), 3)
        finally:
            with observer.condition:
                observer.closed = True
                observer.condition.notify_all()
            encoder.join(timeout=2)
            self.assertFalse(encoder.is_alive())

    def test_deferred_publication_waits_for_video_and_happens_once(self):
        published = []
        observer = SimpleNamespace(
            condition=threading.Condition(), pending=None, closed=False,
            frame=None, sequence=0, video_consumed=0, video_format="jpeg",
            diagnostic_hold_opening_video=False,
            warmup_before_publishing=True, microphone_publishing_started=False,
            opening_microphone_gate=OpeningMicrophoneGate(),
            client=SimpleNamespace(update_publishing=published.append, get_network_stats=lambda: {}),
            on_network_stats_updated=lambda stats: None,
            started=time.monotonic(), last_network_report=0,
            width=16, height=16, fit="cover", background="#ffffff",
            playback=PlaybackBuffer(),
        )
        encoder = threading.Thread(target=Observer.encode_frames, args=(observer,), daemon=True)
        encoder.start()
        try:
            for index, timestamp in enumerate((0, .5, 1, 2), 1):
                with observer.condition:
                    observer.pending = (b"\xff\x00\x00" * 256, 16, 16, observer.started + timestamp)
                    observer.condition.notify_all()
                    self.assertTrue(observer.condition.wait_for(lambda: observer.sequence == index, timeout=2))
                self.assertEqual(len(published), 0 if timestamp < 1 else 1)
            self.assertEqual(published, [{"microphone": {"isPublishing": True}}])
            self.assertFalse(observer.opening_microphone_gate.complete)
        finally:
            with observer.condition:
                observer.closed = True
                observer.condition.notify_all()
            encoder.join(timeout=2)
            self.assertFalse(encoder.is_alive())

    def test_video_is_one_still_until_opening_finishes_then_latest_frame(self):
        gate = OpeningMicrophoneGate()
        observer = SimpleNamespace(
            condition=threading.Condition(), pending=None, closed=False,
            frame=None, sequence=0, video_consumed=0, video_format="jpeg",
            diagnostic_hold_opening_video=True, opening_microphone_gate=gate,
            warmup_before_publishing=False,
            client=None, started=time.monotonic(), last_network_report=0,
            width=16, height=16, fit="cover", background="#ffffff",
            playback=PlaybackBuffer(),
        )
        encoder = threading.Thread(target=Observer.encode_frames, args=(observer,), daemon=True)
        encoder.start()

        def offer(color):
            with observer.condition:
                observer.pending = (bytes(color) * 256, 16, 16, time.monotonic())
                observer.condition.notify_all()
                self.assertTrue(observer.condition.wait_for(
                    lambda: observer.pending is None, timeout=2))

        try:
            offer((255, 0, 0))
            with observer.condition:
                self.assertTrue(observer.condition.wait_for(lambda: observer.sequence == 1, timeout=2))
            first = observer.frame
            offer((0, 255, 0))
            offer((0, 0, 255))
            self.assertEqual(observer.sequence, 1)
            self.assertEqual(observer.frame, first)
            gate.delivered(b"\x00\x08" * 320)
            for _ in range(50):
                gate.delivered(bytes(640))
            offer((255, 255, 255))
            with observer.condition:
                self.assertTrue(observer.condition.wait_for(lambda: observer.sequence == 2, timeout=2))
            self.assertNotEqual(observer.frame, first)
        finally:
            with observer.condition:
                observer.closed = True
                observer.condition.notify_all()
            encoder.join(timeout=2)
            self.assertFalse(encoder.is_alive())

    def test_microphone_is_muted_for_entire_opening_then_full_duplex(self):
        gate = OpeningMicrophoneGate()
        observer = SimpleNamespace(diagnostic_silent_mic=False, opening_microphone_gate=gate,
                                   microphone_gain=MicrophoneGain(0),
                                   condition=threading.Condition())
        voice = b"\x00\x08" * 320
        self.assertEqual(Observer.microphone_frames(observer, voice), bytes(640))
        for _ in range(100):
            gate.delivered(bytes(640))
        self.assertFalse(gate.complete)  # Pre-greeting silence is not its end.
        for _ in range(300):
            gate.delivered(voice)
        for _ in range(35):
            gate.delivered(bytes(640))  # A 700 ms pause within the greeting.
        self.assertFalse(gate.complete)
        gate.delivered(voice)
        self.assertEqual(Observer.microphone_frames(observer, voice), bytes(640))
        for _ in range(49):
            gate.delivered(bytes(640))
        self.assertFalse(gate.complete)
        self.assertTrue(gate.delivered(bytes(640)))
        self.assertEqual(Observer.microphone_frames(observer, voice), voice)
        # Later replies never re-arm suppression, even with echo present.
        self.assertFalse(gate.delivered(voice))
        self.assertEqual(Observer.microphone_frames(observer, voice), voice)

    def test_stalled_output_does_not_enable_microphone(self):
        gate = OpeningMicrophoneGate()
        voice = b"\x00\x08" * 320
        gate.delivered(voice)
        # No delivered samples means no progress, regardless of wall time.
        self.assertEqual(gate.microphone(voice), bytes(640))
        self.assertFalse(gate.complete)

    def observer(self):
        playback = PlaybackBuffer(video_lead=-.2)
        return SimpleNamespace(
            condition=threading.Condition(), playback=playback,
            audio_thread_id=threading.get_native_id(),
            audio_format=None,
            recording=None,
            enqueue_audio=lambda message, captured_at, size:
                playback.push_audio(message, captured_at, size),
            audio_timing=SimpleNamespace(record=lambda *args: None),
            opening_audio=OpeningAudioProbe(),
        )

    def render(self, observer, pcm):
        Observer.audio(observer, "avatar", SimpleNamespace(
            bits_per_sample=16, num_channels=1, audio_frames=pcm), "microphone")

    def test_silent_camera_start_does_not_overflow_or_block_idle_video(self):
        observer = self.observer()
        for _ in range(750):  # Fifteen seconds, beyond the previous 3 s overflow.
            self.render(observer, bytes(640))
        self.assertEqual(observer.playback.audio_bytes, 0)
        self.assertIsNone(observer.playback.origin)
        now = time.monotonic()
        observer.playback.push_video((1, b"idle", 0), now)
        observer.playback.arm(now, True)
        self.assertEqual(observer.playback.take_video(now + .501)[0], 1)
        # Silence after startup is retained, including pauses within speech.
        self.render(observer, bytes(640))
        self.assertEqual(len(observer.playback.audio), 1)

    def test_early_speech_and_its_silent_pauses_are_preserved(self):
        observer = self.observer()
        self.render(observer, b"\x01\x00" + bytes(638))
        self.render(observer, bytes(640))
        self.assertEqual(len(observer.playback.audio), 2)
        self.assertIsNotNone(observer.playback.origin)
        self.assertIsNone(observer.playback.playback_at)

    def test_opening_probe_distinguishes_source_silence_from_callback_stall(self):
        probe = OpeningAudioProbe()
        for index in range(400):
            pcm = (b"\x00\x04" if index < 50 or index >= 60 else b"\x00\x00") * 320
            probe.record(pcm, index * .02)
        self.assertTrue(probe.done)
        self.assertEqual(probe.levels[10:12], [0, 0])
        self.assertEqual(probe.levels[9], 1024)
        self.assertEqual(probe.levels[12], 1024)
        self.assertEqual(max(probe.gaps), 20)


if __name__ == "__main__":
    unittest.main()
