"""Distinguish an inserted delivery stall from a pause in the synthesis itself."""
import unittest

import numpy as np

from compare_provider_audio import compare


class ProviderAudioTest(unittest.TestCase):
    def test_detects_inserted_silence_between_identical_speech(self):
        provider = np.random.default_rng(1).normal(0, 3000, 16000 * 3)
        received = np.concatenate((np.zeros(3200), provider[:16000],
                                   np.zeros(10240), provider[16000:]))
        report = compare(received, provider)
        self.assertTrue(report["same_synthesis_confirmed"])
        self.assertEqual(len(report["timeline_changes"]), 1)
        self.assertEqual(report["timeline_changes"][0]["inserted_ms"], 640)

    def test_same_prosodic_pause_is_not_a_delivery_stall(self):
        voice = np.random.default_rng(2).normal(0, 3000, 16000 * 3)
        provider = np.concatenate((voice[:16000], np.zeros(10240), voice[16000:]))
        report = compare(np.concatenate((np.zeros(3200), provider)), provider)
        self.assertTrue(report["same_synthesis_confirmed"])
        self.assertEqual(report["timeline_changes"], [])


if __name__ == "__main__":
    unittest.main()
