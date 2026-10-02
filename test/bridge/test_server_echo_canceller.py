"""Speaker reference alignment is isolated per observer and adds no queue wait."""
from collections import deque
import threading
import unittest

import numpy as np

from server_echo_canceller import ServerEchoCanceller


class ServerEchoCancellerTest(unittest.TestCase):
    def canceller(self):
        instance = ServerEchoCanceller.__new__(ServerEchoCanceller)
        instance.delay = .2
        instance.references = deque(maxlen=128)
        instance.lock = threading.Lock()
        self.seen = []

        class Probe:
            def process(_, near, far):
                self.seen.append(far.copy())
                return near.copy()

        instance.processor = Probe()
        return instance

    def test_correct_reference_is_selected_without_delaying_microphone(self):
        canceller = self.canceller()
        near = np.full(320, 1500, dtype="<i2").tobytes()
        past = np.full(320, 300, dtype="<i2").tobytes()
        future = np.full(320, 800, dtype="<i2").tobytes()
        canceller.rendered(past, 10.0)
        canceller.rendered(future, 10.1)
        self.assertEqual(canceller.process(near, 10.22), near)
        np.testing.assert_array_equal(self.seen[-1], np.full(320, 300))
        self.assertEqual(canceller.process(near, 10.32), near)
        np.testing.assert_array_equal(self.seen[-1], np.full(320, 800))

    def test_missing_future_or_stale_reference_is_silence(self):
        canceller = self.canceller()
        near = bytes(640)
        canceller.process(near, 10)
        self.assertFalse(np.any(self.seen[-1]))
        canceller.rendered(b"\x00\x08" * 320, 10)
        canceller.process(near, 10.1)
        self.assertFalse(np.any(self.seen[-1]))
        canceller.process(near, 11)
        self.assertFalse(np.any(self.seen[-1]))

    def test_histories_are_bounded_and_independent(self):
        first = self.canceller()
        second = self.canceller()
        for index in range(200):
            first.rendered(bytes(640), index * .02)
        self.assertEqual(len(first.references), 128)
        self.assertEqual(len(second.references), 0)


if __name__ == "__main__":
    unittest.main()
