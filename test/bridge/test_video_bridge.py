"""Offline wire-format checks; never joins a Daily room or consumes credits."""
import unittest
import io
import subprocess
import sys

from PIL import Image

import av

from video_bridge import H264Encoder, display_frame, encode, encode_rgb565, exact_frame, validate_dimensions, validate_framing


class VideoFormatTest(unittest.TestCase):
    def test_startup_jpeg_reduces_quality_without_changing_dimensions(self):
        source = Image.new("RGB", (410, 502), "red")
        with Image.open(io.BytesIO(encode(source, 40))) as startup:
            with Image.open(io.BytesIO(encode(source))) as steady:
                self.assertEqual(startup.size, steady.size)
                self.assertEqual(steady.size, (410, 502))
                self.assertGreater(sum(startup.quantization[0]), sum(steady.quantization[0]))

    def test_both_amoled_targets_preserve_exact_size_on_the_wire(self):
        for size in ((368, 448), (410, 502)):
            with self.subTest(size=size):
                validate_dimensions(*size, "jpeg")
                source = Image.new("RGB", (396, 396), "red")
                jpeg = encode(display_frame(source, *size))
                with Image.open(io.BytesIO(jpeg)) as decoded:
                    self.assertEqual(decoded.size, size)
                    self.assertTrue(all(abs(a - b) <= 3 for a, b in zip(decoded.getpixel((100, 100)), (255, 0, 0))))
                self.assertLessEqual(len(jpeg), 65536)

    def test_dimensions_cannot_overrun_native_decoder(self):
        for size in ((513, 448), (368, 0), (-1, 448), (True, 448), (368.0, 448), ("368", 448)):
            with self.subTest(size=size), self.assertRaises(ValueError):
                validate_dimensions(*size, "jpeg")
        with self.assertRaises(ValueError):
            validate_dimensions(369, 448, "h264")

    def test_display_scale_stays_fixed_when_source_resolution_changes(self):
        low = Image.new("RGB", (192, 192), "white")
        low.paste("red", (48, 48, 144, 144))
        high = low.resize((384, 384), Image.Resampling.NEAREST)
        first = display_frame(low, 368, 448)
        second = display_frame(high, 368, 448)
        self.assertEqual(first.size, (368, 448))
        self.assertEqual(second.size, first.size)
        for point in ((184, 224), (30, 30), (184, 130), (184, 318)):
            self.assertEqual(first.getpixel(point), second.getpixel(point))
        self.assertEqual(first.getpixel((184, 130)), (255, 0, 0))

    def test_contain_matches_offline_square_portrait_without_extra_zoom(self):
        # A padded square source must occupy exactly the screen width, with
        # vertical margins. Cover would enlarge this marker by 448/368.
        for size in ((368, 448), (410, 502)):
            for source_width in (192, 384, 528):
                with self.subTest(size=size, source_width=source_width):
                    source = Image.new("RGB", (source_width, source_width), "red")
                    frame = display_frame(source, *size, "contain", "#000000")
                    self.assertEqual(frame.size, size)
                    self.assertEqual(frame.getpixel((size[0] // 2, 0)), (0, 0, 0))
                    self.assertEqual(frame.getpixel((0, size[1] // 2)), (255, 0, 0))
                    top = (size[1] - size[0]) // 2
                    self.assertEqual(frame.getpixel((0, top - 1)), (0, 0, 0))
                    self.assertEqual(frame.getpixel((0, top)), (255, 0, 0))
                    self.assertEqual(frame.getpixel((0, top + size[0])), (0, 0, 0))

    def test_framing_validation(self):
        validate_framing("contain", "#000000")
        for fit, background in (("stretch", "#ffffff"), ("contain", "bad"), ("contain", "#zzzzzz")):
            with self.subTest(fit=fit, background=background), self.assertRaises(ValueError):
                validate_framing(fit, background)

    def test_primary_colors_and_panel_byte_order(self):
        image = Image.new("RGB", (4, 1))
        image.putdata([(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 255)])
        self.assertEqual(encode_rgb565(image, "be"), bytes.fromhex("f80007e0001fffff"))
        self.assertEqual(encode_rgb565(image, "le"), bytes.fromhex("00f8e0071f00ffff"))

    def test_crop_pad_without_resampling(self):
        image = Image.new("RGB", (396, 396), "red")
        image.putpixel((14, 0), (0, 0, 255))
        result = exact_frame(image, 368, 448)
        self.assertEqual(result.size, (368, 448))
        self.assertEqual(result.getpixel((0, 25)), (255, 255, 255))
        self.assertEqual(result.getpixel((0, 26)), (0, 0, 255))
        self.assertEqual(result.getpixel((1, 26)), (255, 0, 0))
        self.assertEqual(result.getpixel((0, 422)), (255, 255, 255))
        raw = encode_rgb565(result, "be")
        self.assertEqual(len(raw), 368 * 448 * 2)
        offset = 26 * 368 * 2
        self.assertEqual(raw[offset:offset + 4], bytes.fromhex("001ff800"))

    def test_jpeg_stays_available(self):
        image = exact_frame(Image.new("RGB", (396, 396), "red"), 368, 448)
        jpeg = encode(image)
        self.assertLessEqual(len(jpeg), 65536)
        self.assertTrue(jpeg.startswith(b"\xff\xd8"))
        self.assertTrue(jpeg.endswith(b"\xff\xd9"))

    def test_h264_references_and_half_second_recovery_without_reordering(self):
        encoder = H264Encoder(368, 448)
        decoder = av.CodecContext.create("h264", "r")
        keyframes = []
        for index, color in enumerate(("red", "green", "blue") * 4):
            encoded = encoder.encode(Image.new("RGB", (368, 448), color))
            self.assertLessEqual(len(encoded), 262144)
            frames = decoder.decode(av.Packet(encoded))
            self.assertEqual(len(frames), 1)
            self.assertEqual((frames[0].width, frames[0].height), (368, 448))
            expected = Image.new("RGB", (1, 1), color).getpixel((0, 0))
            actual = frames[0].to_image().getpixel((100, 100))
            self.assertTrue(all(abs(a - b) <= 5 for a, b in zip(actual, expected)))
            if frames[0].key_frame:
                keyframes.append(index)
                # Recovery after dropping a reference chain starts immediately.
                cold = av.CodecContext.create("h264", "r")
                self.assertEqual(len(cold.decode(av.Packet(encoded))), 1)
        self.assertEqual(keyframes, [0, 5, 10])


class DailyAudioLifecycleTest(unittest.TestCase):
    def test_synchronous_microphone_writes_allow_track_teardown(self):
        # Software-only Daily sources: no CallClient, room, microphone capture
        # or network media. Bound a native deadlock instead of hanging unittest.
        result = subprocess.run([sys.executable, "-c", """
import gc
from daily import Daily, CustomAudioSource, CustomAudioTrack
Daily.init()
for _ in range(4):
    source = CustomAudioSource(16000, 1, True)
    track = CustomAudioTrack(source)
    for _ in range(4):
        assert source.write_frames(bytes(640)) >= 0
    del track
    del source
    gc.collect()
Daily.deinit()
print('Synchronous audio writes and native track teardown completed')
"""], capture_output=True, text=True, timeout=8)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("native track teardown completed", result.stdout)


if __name__ == "__main__":
    unittest.main()
