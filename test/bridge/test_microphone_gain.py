"""PCM level, peak headroom and opening-gate checks without hosted sessions."""
import threading
import unittest
from types import SimpleNamespace

import numpy as np

from microphone_gain import MicrophoneGain
from opening_microphone_gate import OpeningMicrophoneGate
from video_bridge import Observer


class MicrophoneGainTest(unittest.TestCase):
    def test_noise_estimate_trains_during_protected_opening_without_publishing(self):
        class Suppressor:
            calls = 0

            def process(self, samples):
                self.calls += 1
                return (samples / 2).astype("<i2")

        gate = OpeningMicrophoneGate()
        suppressor = Suppressor()
        observer = SimpleNamespace(diagnostic_silent_mic=False, condition=threading.Condition(),
                                   opening_microphone_gate=gate, microphone_gain=MicrophoneGain(0),
                                   microphone_noise_suppressor=suppressor)
        voice = np.full(320, 4000, dtype="<i2").tobytes()
        self.assertEqual(Observer.microphone_frames(observer, voice), bytes(640))
        self.assertEqual(suppressor.calls, 1)
        gate.complete = True
        output = np.frombuffer(Observer.microphone_frames(observer, voice), dtype="<i2")
        self.assertEqual(suppressor.calls, 2)
        self.assertTrue(np.all(output == 2000))

    def test_quiet_speech_is_boosted_with_unchanged_packet_length(self):
        source = np.array([-1000, -300, 0, 300, 1000], dtype="<i2")
        output = MicrophoneGain().apply(source.tobytes())
        self.assertEqual(len(output), source.nbytes)
        np.testing.assert_allclose(np.frombuffer(output, dtype="<i2"), source * 10 ** .3, atol=1)

    def test_loud_positive_and_negative_peaks_do_not_clip_or_wrap(self):
        source = np.array([-32768, -16000, 0, 16000, 32767], dtype="<i2")
        output = np.frombuffer(MicrophoneGain(12).apply(source.tobytes()), dtype="<i2")
        self.assertLessEqual(int(np.max(np.abs(output.astype(np.int32)))), 30000)
        np.testing.assert_array_equal(np.sign(output), np.sign(source))
        self.assertEqual(output[0], -30000)

    def test_disabled_gain_and_silence_are_unchanged(self):
        pcm = bytes(range(256))
        self.assertEqual(MicrophoneGain(0).apply(pcm), pcm)
        self.assertEqual(MicrophoneGain().apply(bytes(640)), bytes(640))
        self.assertEqual(MicrophoneGain().apply(b""), b"")

    def test_opening_remains_silent_and_completed_greeting_enables_boost(self):
        gate = OpeningMicrophoneGate()
        observer = SimpleNamespace(diagnostic_silent_mic=False, condition=threading.Condition(),
                                   opening_microphone_gate=gate, microphone_gain=MicrophoneGain())
        voice = np.full(320, 1000, dtype="<i2").tobytes()
        self.assertEqual(Observer.microphone_frames(observer, voice), bytes(640))
        gate.complete = True
        output = np.frombuffer(Observer.microphone_frames(observer, voice), dtype="<i2")
        self.assertTrue(np.all(output > 1900))
        observer.diagnostic_silent_mic = True
        self.assertEqual(Observer.microphone_frames(observer, voice), bytes(640))

    def test_both_microphones_remain_live_during_a_character_reply(self):
        voice = np.full(320, 1000, dtype="<i2").tobytes()
        observers = []
        for _ in range(2):
            gate = OpeningMicrophoneGate()
            gate.complete = True
            observers.append(SimpleNamespace(
                diagnostic_silent_mic=False, condition=threading.Condition(),
                opening_microphone_gate=gate, microphone_gain=MicrophoneGain(0),
                recording=None, enqueue_audio=lambda message: None))
        speaker, listener = observers
        for _ in range(2):
            Observer.on_app_message(speaker, {
                "type": "agent_transcription", "transcription": "A reply still playing."
            }, "avatar")
            speaker.opening_microphone_gate.delivered(voice)
            for observer in (speaker, listener):
                self.assertEqual(Observer.microphone_frames(observer, voice), voice)

    def test_invalid_gain_is_rejected(self):
        for gain in (-1, 13, float("nan"), float("inf")):
            with self.subTest(gain=gain), self.assertRaises(ValueError):
                MicrophoneGain(gain)

    def test_native_automatic_gain_boosts_quiet_input_without_extra_samples(self):
        phase = np.arange(320) / 16000
        source = (1000 * np.sin(2 * np.pi * 200 * phase)).astype("<i2")
        gain = MicrophoneGain(0, automatic=True)
        output = np.frombuffer(gain.apply(source.tobytes()), dtype="<i2")
        self.assertEqual(len(output), len(source))
        self.assertGreater(np.sqrt(np.mean(output.astype(float) ** 2)),
                           np.sqrt(np.mean(source.astype(float) ** 2)))

    def test_automatic_gain_keeps_loud_input_within_peak_headroom(self):
        phase = np.arange(320) / 16000
        source = (32767 * np.sin(2 * np.pi * 200 * phase)).astype("<i2")
        gain = MicrophoneGain(0, automatic=True)
        for _ in range(10):
            output = np.frombuffer(gain.apply(source.tobytes()), dtype="<i2").astype(np.int32)
            self.assertLessEqual(int(np.max(np.abs(output))), 30000)

    def test_muted_turn_does_not_train_automatic_gain_or_leak_audio(self):
        gate = OpeningMicrophoneGate()
        gain = MicrophoneGain(0, automatic=True)
        observer = SimpleNamespace(diagnostic_silent_mic=False, condition=threading.Condition(),
                                   opening_microphone_gate=gate,
                                   microphone_gain=gain)
        voice = np.full(320, 1000, dtype="<i2").tobytes()
        gain.apply(voice)
        before = gain.gain_db
        for _ in range(100):
            self.assertEqual(Observer.microphone_frames(observer, voice), bytes(640))
        self.assertEqual(gain.gain_db, before)
        gate.complete = True
        self.assertNotEqual(Observer.microphone_frames(observer, voice), bytes(640))

    def test_devices_have_independent_automatic_gain_state(self):
        first = MicrophoneGain(0, automatic=True)
        second = MicrophoneGain(0, automatic=True)
        self.assertIsNot(first.processor, second.processor)
        before = second.gain_db
        loud = np.full(320, 30000, dtype="<i2").tobytes()
        for _ in range(50):
            first.apply(loud)
        self.assertEqual(second.gain_db, before)


if __name__ == "__main__":
    unittest.main()
