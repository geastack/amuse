"""Deterministic startup, pacing, backpressure and Stop checks; no rooms."""
import unittest

from playback_buffer import PlaybackBuffer


class PlaybackBufferTest(unittest.TestCase):
    def test_zero_delay_sends_burst_immediately_and_latest_video_without_rebasing(self):
        playback = PlaybackBuffer(0)
        playback.push_video((1, b"idle", 0), 10)
        for message in ("first", "second", "tail"):
            playback.push_audio(message, 11, 640)
        playback.push_video((2, b"latest", 1000), 11)
        self.assertIsNone(playback.take_audio(11))
        playback.arm(12, True)
        self.assertEqual(playback.take_video(12)[0], 2)
        for message in ("first", "second", "tail"):
            self.assertEqual(playback.take_audio(12), message)
        self.assertEqual(playback.audio_bytes, 0)
        playback.push_audio("next turn", 20, 640)
        playback.push_video((3, b"live", 10000), 20)
        self.assertEqual(playback.take_audio(20), "next turn")
        self.assertEqual(playback.take_video(20)[0], 3)

    def test_device_reservoir_keeps_shared_playback_and_video_deadlines(self):
        playback = PlaybackBuffer(.3, audio_lead=.14)
        for index in range(20):
            playback.push_audio(str(index), 10 + index * .02, 640)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.arm(10, True)
        # Transport starts earlier, but 140 ms on-device restores 300 ms.
        self.assertIsNone(playback.take_audio(10.159))
        self.assertEqual(playback.take_audio(10.161), "0")
        self.assertAlmostEqual(playback.due(10) + .14, 10.3)
        self.assertIsNone(playback.take_video(10.299))
        self.assertEqual(playback.take_video(10.301)[0], 1)
        self.assertAlmostEqual(playback.due(12) + .14, 12.3)

    def test_device_reservoir_survives_first_second_wifi_stall(self):
        playback = PlaybackBuffer(.3, audio_lead=.14)
        playback.push_audio("speech", 10, 640)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.arm(10, True)
        send_at = playback.due(10)
        arrivals = []
        # Steady 20 ms source, then an 80 ms TCP stall and an ordered burst.
        for index in range(150):
            latency = .08 if 50 <= index < 54 else .015
            arrival = send_at + index * .02 + latency
            arrivals.append(max(arrival, arrivals[-1] if arrivals else arrival))

        def underruns(start_delay):
            packet = queued = missing = 0
            start = arrivals[0] + start_delay
            for tick in range(250):  # 10 ms speaker quanta, before the final tail.
                now = start + tick * .01
                while packet < len(arrivals) and arrivals[packet] <= now + 1e-9:
                    queued += 320
                    packet += 1
                missing += queued < 160
                queued = max(0, queued - 160)
            return missing

        self.assertGreater(underruns(0), 0)
        self.assertEqual(underruns(.14), 0)

    def test_transport_lead_cannot_exceed_shared_delay(self):
        with self.assertRaises(ValueError):
            PlaybackBuffer(.3, audio_lead=.4)

    def test_both_connections_and_media_must_exist_before_shared_start(self):
        playback = PlaybackBuffer()
        playback.push_audio("first", 10, 640)
        playback.arm(10, True)
        self.assertIsNone(playback.playback_at)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.arm(10, False)
        self.assertIsNone(playback.playback_at)
        playback.arm(10, True)
        self.assertAlmostEqual(playback.playback_at, 10.3)
        self.assertIsNone(playback.take_audio(10.299))
        self.assertIsNone(playback.take_video(10.299))
        self.assertEqual(playback.take_audio(10.3), "first")
        self.assertEqual(playback.take_video(10.3)[0], 1)

    def test_burst_is_paced_and_short_final_audio_is_not_lost(self):
        playback = PlaybackBuffer()
        for message in ("first", "second", "tail"):
            playback.push_audio(message, 10, 640)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.arm(10, True)
        self.assertEqual(playback.take_audio(10.3), "first")
        self.assertIsNone(playback.take_audio(10.301))
        self.assertEqual(playback.take_audio(10.321), "second")
        self.assertEqual(playback.take_audio(10.341), "tail")
        self.assertEqual(playback.audio_bytes, 0)
        # A later turn retains the same clock; no second startup wait.
        playback.push_audio("next turn", 12, 640)
        playback.arm(12, True)
        self.assertIsNone(playback.take_audio(12.299))
        self.assertEqual(playback.take_audio(12.301), "next turn")
        self.assertAlmostEqual(playback.playback_at, 10.3)

    def test_idle_video_starts_without_speech_and_later_audio_keeps_clock(self):
        playback = PlaybackBuffer(video_lead=-.2)
        playback.push_video((1, b"idle", 0), 10)
        playback.arm(10, False)
        self.assertIsNone(playback.playback_at)
        playback.arm(10, True)
        self.assertIsNone(playback.take_video(10.499))
        self.assertEqual(playback.take_video(10.501)[0], 1)
        playback.push_audio("first speech", 12, 640)
        self.assertIsNone(playback.take_audio(12.299))
        self.assertEqual(playback.take_audio(12.301), "first speech")
        self.assertAlmostEqual(playback.playback_at, 10.3)

    def test_newest_due_video_wins_without_discarding_future_frames(self):
        playback = PlaybackBuffer()
        playback.push_audio("first", 10, 640)
        for sequence in range(6):
            playback.push_video((sequence + 1, b"jpeg", sequence * 50), 10 + sequence * .05)
        playback.arm(10, True)
        self.assertEqual(playback.take_video(10.401)[0], 3)
        self.assertEqual(len(playback.video), 3)
        self.assertIsNone(playback.take_video(10.42))
        self.assertEqual(playback.take_video(10.601)[0], 6)

    def test_callback_stall_within_reservoir_does_not_delay_pcm_clock(self):
        playback = PlaybackBuffer()
        playback.push_audio("first", 10, 640)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.arm(10, True)
        # The second 20 ms chunk arrives 100 ms late, before playback starts.
        playback.push_audio("second", 10.12, 640)
        self.assertEqual(playback.take_audio(10.3), "first")
        self.assertIsNone(playback.take_audio(10.31))
        self.assertEqual(playback.take_audio(10.321), "second")

    def test_video_delivery_lead_preserves_audio_preload_and_later_frame_spacing(self):
        playback = PlaybackBuffer(video_lead=.1)
        playback.push_audio("speech", 10, 640)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.push_video((2, b"jpeg", 50), 10.05)
        playback.arm(10, True)
        self.assertIsNone(playback.take_video(10.199))
        self.assertEqual(playback.take_video(10.201)[0], 1)
        self.assertIsNone(playback.take_audio(10.201))
        self.assertIsNone(playback.take_video(10.249))
        self.assertEqual(playback.take_video(10.251)[0], 2)
        self.assertIsNone(playback.take_audio(10.299))
        self.assertEqual(playback.take_audio(10.301), "speech")

    def test_controls_do_not_wait_for_media_and_late_video_has_first_picture(self):
        playback = PlaybackBuffer()
        playback.push_audio("speech", 10, 640)
        playback.push_audio("control", 10)
        self.assertEqual(playback.take_audio(10), "control")
        playback.push_video((1, b"jpeg", 500), 10.5)
        playback.arm(10.5, True)
        self.assertEqual(playback.take_video(10.8)[0], 1)
        self.assertEqual(playback.take_audio(10.8), "speech")

    def test_video_delay_preserves_audio_deadline(self):
        playback = PlaybackBuffer(video_lead=-.1)
        playback.push_audio("speech", 10, 640)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.arm(10, True)
        self.assertEqual(playback.take_audio(10.301), "speech")
        self.assertIsNone(playback.take_video(10.301))
        self.assertIsNone(playback.take_video(10.399))
        self.assertEqual(playback.take_video(10.401)[0], 1)

    def test_idle_frames_before_audio_do_not_create_a_playback_backlog(self):
        playback = PlaybackBuffer()
        for sequence in range(100):
            playback.push_video((sequence, b"jpeg", sequence * 50), 5 + sequence * .05)
        self.assertEqual(len(playback.video), 32)
        playback.push_audio("first", 10, 640)
        playback.arm(10, True)
        self.assertEqual(playback.take_video(10.3)[0], 99)
        self.assertFalse(playback.video)

    def test_dependent_video_overwrite_and_audio_overflow_fail_closed(self):
        playback = PlaybackBuffer()
        playback.push_video((1, b"h264", 0), 10, dependent=True)
        with self.assertRaises(ValueError):
            playback.push_video((2, b"h264", 100), 10.1, dependent=True)
        with self.assertRaises(ValueError):
            playback.push_audio("x" * (128 * 1024 + 1), 10, 640)
        self.assertEqual(playback.audio_bytes, 0)

    def test_stop_clears_both_queues(self):
        playback = PlaybackBuffer()
        playback.push_audio("speech", 10, 640)
        playback.push_audio("control", 10)
        playback.push_video((1, b"jpeg", 0), 10)
        playback.arm(10, True)
        playback.clear()
        self.assertIsNone(playback.take_audio(11))
        self.assertIsNone(playback.take_video(11))
        self.assertEqual(playback.audio_bytes, 0)


if __name__ == "__main__":
    unittest.main()
