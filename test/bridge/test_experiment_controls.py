"""Live settings remain opt-in, authenticated, and confined to one joined room."""
import io
import json
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from video_bridge import Handler
from microphone_gain import MicrophoneGain


class ExperimentControlsTest(unittest.TestCase):
    def request(self, server, body, authorization="Bearer lab-token"):
        payload = json.dumps(body).encode()
        handler = object.__new__(Handler)
        handler.server = server
        handler.path = "/experiment/audio"
        handler.headers = {"Authorization": authorization, "Content-Length": str(len(payload))}
        handler.connection = SimpleNamespace(settimeout=lambda _: None)
        handler.rfile = io.BytesIO(payload)
        result = []
        handler.json = lambda status, body: result.append((status, body))
        handler.do_POST()
        return result[0]

    def test_auth_opt_in_room_scope_and_atomic_validation(self):
        first = SimpleNamespace(room_url="https://test.daily.co/first", closed=False,
                                condition=threading.Condition(), microphone_noise_level=2,
                                microphone_noise_suppressor=object(),
                                microphone_gain=MicrophoneGain(0),
                                opening_microphone_gate=SimpleNamespace(complete=True))
        second = SimpleNamespace(room_url="https://test.daily.co/second", closed=False,
                                 microphone_noise_level=1)
        server = SimpleNamespace(token="lab-token", lock=threading.Lock(), streams={"a": first, "b": second})
        body = {"room_url": first.room_url, "noise_level": -1}
        self.assertEqual(self.request(server, body, "Bearer wrong")[0], 401)
        self.assertEqual(self.request(server, body)[0], 404)
        server.experiment_controls = True
        self.assertEqual(self.request(server, {"room_url": "https://test.daily.co/other"})[0], 404)
        self.assertEqual(self.request(server, {**body, "noise_level": True})[0], 400)
        self.assertEqual(first.microphone_noise_level, 2)
        first.experiment_video_fps = 0
        self.assertEqual(self.request(server, {**body, "video_fps": 2, "noise_level": 99})[0], 400)
        self.assertEqual(first.experiment_video_fps, 0)
        for invalid in (-1, 13, True, "6", float("nan"), float("inf")):
            self.assertEqual(self.request(server, {**body, "microphone_gain_db": invalid})[0], 400)
            self.assertEqual(first.microphone_noise_level, 2)
        with patch.dict("sys.modules", {"pywebrtc_audio": SimpleNamespace(NoiseSuppressor=lambda **_: object())}):
            status, result = self.request(server, body)
        self.assertEqual(status, 200)
        self.assertEqual(result, {"noise_level": -1, "microphone_gain_db": 0.0, "barge_in": False, "speaker_held": False,
                                  "barge_in_triggers": 0, "microphone_ready": True, "events": [],
                                  "video_fps": 0, "speaker_rms": 0.0, "last_voice_ms": 0})
        self.assertIsNone(first.microphone_noise_suppressor)
        self.assertEqual(second.microphone_noise_level, 1)
        status, result = self.request(server, {"room_url": first.room_url, "microphone_gain_db": 4.7})
        self.assertEqual(status, 200)
        self.assertEqual(result["microphone_gain_db"], 4.7)
        self.assertAlmostEqual(first.microphone_gain.gain_db, 4.7)
        self.assertFalse(hasattr(second, "microphone_gain_db"))
        first.closed = True
        self.assertEqual(self.request(server, body)[0], 404)
