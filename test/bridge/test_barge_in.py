"""A microphone-only hold must not release an ignored response by timeout."""
import unittest
import numpy as np
from barge_in import BargeInHold


class Detector:
    probability = .95

    def process(self, _):
        return self.probability


class BargeInTest(unittest.TestCase):
    def test_new_speaker_utterance_settles_before_microphone_can_hold(self):
        hold = BargeInHold(Detector())
        far = np.tile(np.array([2000, -2000], dtype="<i2"), 80).tobytes()
        near = np.full(160, 1500, dtype="<i2").tobytes()
        for _ in range(106):
            hold.speaker(far)
            self.assertFalse(hold.microphone(near, True, True))
        hold.speaker(far)
        self.assertTrue(hold.microphone(near, True, True))

    def test_quiet_residual_echo_cannot_hold_even_with_high_voice_probability(self):
        hold = BargeInHold(Detector())
        residual = np.full(160, 900, dtype="<i2").tobytes()
        for _ in range(100):
            self.assertFalse(hold.microphone(residual, True, True))
        self.assertEqual(hold.triggers, 0)
        speech = np.full(160, 1500, dtype="<i2").tobytes()
        for _ in range(7):
            self.assertFalse(hold.microphone(speech, True, True))
        self.assertTrue(hold.microphone(speech, True, True))

    def test_delayed_speaker_echo_is_rejected_but_independent_voice_can_hold(self):
        hold = BargeInHold(Detector())
        rng = np.random.default_rng(31)
        far = rng.integers(-6000, 6000, 19200, dtype=np.int16)
        hold.speaker(far.astype("<i2").tobytes())
        # Keep this echo above the level floor so the correlation veto is tested.
        echo = (-.5 * far[12800:15360]).astype("<i2").tobytes()
        self.assertFalse(hold.microphone(echo, True, True))
        self.assertGreater(hold.echo_correlation, .99)
        near = rng.integers(-2000, 2000, 2560, dtype=np.int16).astype("<i2").tobytes()
        self.assertTrue(hold.microphone(near, True, True))
        self.assertLess(hold.echo_correlation, .15)

    def test_qualifies_speech_and_keeps_old_reply_silent_until_new_turn_boundary(self):
        detector = Detector()
        hold = BargeInHold(detector)
        speech = np.full(320, 1000, dtype="<i2").tobytes()
        quiet = bytes(len(speech))
        # Train while greeting is protected, but do not interrupt it.
        for _ in range(20):
            self.assertFalse(hold.microphone(speech, False, True))
        detector.probability = .1
        hold.microphone(speech, True, True)
        detector.probability = .95
        for _ in range(3):
            self.assertFalse(hold.microphone(speech, True, True))
        self.assertTrue(hold.microphone(speech, True, True))
        self.assertEqual(hold.triggers, 1)
        for _ in range(300):
            self.assertEqual(hold.speaker(speech), quiet)
        hold.provider({"type": "agent_transcription", "transcription": "Old reply"})
        for _ in range(10):
            hold.speaker(quiet)
        self.assertTrue(hold.active)
        hold.provider({"type": "user_transcription", "transcription": "New question"})
        hold.provider({"type": "agent_transcription", "transcription": "New answer"})
        # A partial provider turn must not unmute over the rest of the caller.
        for _ in range(30):
            hold.microphone(speech, True, True)
            hold.speaker(quiet)
            self.assertTrue(hold.active)
        detector.probability = .1
        for _ in range(25):
            hold.microphone(quiet, True, False)
        hold.speaker(speech)
        for _ in range(7):
            hold.speaker(quiet)
            self.assertTrue(hold.active)
        hold.speaker(quiet)
        self.assertFalse(hold.active)
        self.assertEqual(hold.speaker(speech), speech)

    def test_quiet_speaker_and_short_voice_bursts_do_not_latch(self):
        detector = Detector()
        hold = BargeInHold(detector)
        frame = bytes(320)
        for _ in range(40):
            self.assertFalse(hold.microphone(frame, True, False))
        detector.probability = .1
        hold.microphone(frame, True, True)
        detector.probability = .95
        for _ in range(7):
            self.assertFalse(hold.microphone(frame, True, True))
        detector.probability = .1
        self.assertFalse(hold.microphone(frame, True, True))
        self.assertFalse(hold.active)
