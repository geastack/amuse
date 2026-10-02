"""Late peer audio must survive the raw-video capture deadline."""
import queue
import threading
import unittest

from media_recording import MediaRecording


class RecordingTest(unittest.TestCase):
    def test_audio_and_events_continue_after_raw_video_cutoff(self):
        recording = object.__new__(MediaRecording)
        recording.started = 10
        recording.seconds = 45
        recording.closed = False
        recording.lock = threading.Lock()
        recording.pending = queue.SimpleQueue()
        recording.record("source-video", b"pixels", 54)
        recording.record("source-video", b"late-pixels", 70)
        recording.record("source-pcm", b"peer-speech", 70)
        recording.record("microphone-pcm", b"captured-speech", 70)
        recording.record("forwarded-microphone-pcm", b"forwarded-speech", 70)
        recording.record("sent", b'{"pcm":"c3BlZWNo"}', 70)
        recording.record("avatar-event", {"type": "user_transcription"}, 70)
        names = []
        while not recording.pending.empty():
            names.append(recording.pending.get()[0])
        self.assertEqual(names, ["source-video", "source-pcm", "microphone-pcm",
                                 "forwarded-microphone-pcm", "sent", "avatar-event"])
        recording.closed = True
        recording.record("source-pcm", b"after-stop", 71)
        self.assertTrue(recording.pending.empty())


if __name__ == "__main__":
    unittest.main()
