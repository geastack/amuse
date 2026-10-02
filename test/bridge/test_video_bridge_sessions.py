"""Concurrent device registration and isolated Stop; no paid rooms or media."""
import io
import json
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from video_bridge import Bridge, Handler


class SessionTest(unittest.TestCase):
    def test_two_devices_join_concurrently_and_stop_independently(self):
        joined = threading.Barrier(2)

        class Observer:
            def __init__(self, width, height, video_format, *args):
                self.size = (width, height)
                self.video_format = video_format
                self.closed = False
                self.claimed = False
                self.room = None

            def join(self, url, token):
                self.room = url
                joined.wait(timeout=3)

            def close(self):
                self.closed = True

        class Connection:
            def settimeout(self, timeout):
                pass

        def request(server, path, body):
            payload = json.dumps(body).encode()
            handler = object.__new__(Handler)
            handler.server = server
            handler.path = path
            handler.headers = {
                "Authorization": "Bearer " + server.token,
                "Content-Length": str(len(payload)),
            }
            handler.connection = Connection()
            handler.rfile = io.BytesIO(payload)
            result = []
            handler.json = lambda status, body: result.append((status, body))
            handler.do_POST()
            return result[0]

        with (patch("video_bridge.Observer", Observer),
              patch("video_bridge.threading.Timer"),
              patch("video_bridge.ThreadingHTTPServer.__init__", return_value=None)):
            server = Bridge(("127.0.0.1", 0), "test-token")
            try:
                def start(size, room):
                    return request(server, "/streams", {
                        "room_url": room, "token": "test-room-token",
                        "width": size[0], "height": size[1],
                    })

                with ThreadPoolExecutor(max_workers=2) as pool:
                    first = pool.submit(start, (368, 448), "https://test.daily.co/first")
                    second = pool.submit(start, (410, 502), "https://test.daily.co/second")
                    first_status, first_body = first.result(timeout=5)
                    second_status, second_body = second.result(timeout=5)

                self.assertEqual((first_status, second_status), (200, 200))
                first_id, second_id = first_body["stream_id"], second_body["stream_id"]
                self.assertNotEqual(first_id, second_id)
                first_observer, second_observer = server.streams[first_id], server.streams[second_id]
                self.assertEqual(first_observer.size, (368, 448))
                self.assertEqual(second_observer.size, (410, 502))
                self.assertNotEqual(first_observer.room, second_observer.room)
                self.assertEqual(request(server, "/stop", {"stream_id": first_id})[0], 200)
                self.assertTrue(first_observer.closed)
                self.assertFalse(second_observer.closed)
                self.assertEqual(list(server.streams), [second_id])
                self.assertEqual(request(server, "/stop", {"stream_id": second_id})[0], 200)
                self.assertTrue(second_observer.closed)
                self.assertFalse(server.streams)
            finally:
                for identity in list(server.streams):
                    server.remove(identity)


if __name__ == "__main__":
    unittest.main()
