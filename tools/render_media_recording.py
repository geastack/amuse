"""Render the recorded incoming RGB frames and PCM into a watchable MP4."""
import argparse
from fractions import Fraction
import json
from pathlib import Path
import wave

import av
import numpy as np
from PIL import Image, ImageOps


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prefix")
    args = parser.parse_args()
    entries = [json.loads(line) for line in Path(args.prefix + "-events.jsonl").read_text().splitlines()]
    entries = sorted((entry for entry in entries if entry["stream"] in ("source-pcm", "source-video")),
                     key=lambda entry: entry["monotonic"])
    first = next(entry for entry in entries if entry["stream"] == "source-pcm")
    origin = first["monotonic"] - first["bytes"] / 32000
    pictures = [entry for entry in entries if entry["stream"] == "source-video"]
    width = max(entry["width"] for entry in pictures)
    height = max(entry["height"] for entry in pictures)
    with av.open(args.prefix + "-received.mp4", "w") as output, \
            Path(args.prefix + "-source-video.rgb").open("rb") as pixels, \
            wave.open(args.prefix + "-source-pcm.wav") as pcm:
        video = output.add_stream("libx264", rate=30)
        video.width, video.height, video.pix_fmt = width, height, "yuv420p"
        video.codec_context.time_base = Fraction(1, 1000)
        video.codec_context.thread_count = 2
        video.options = {"preset": "veryfast", "tune": "zerolatency", "crf": "18"}
        audio = output.add_stream("aac", rate=16000)
        audio.layout = "mono"
        resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
        for entry in entries:
            if entry["stream"] == "source-video":
                pixels.seek(entry["offset"])
                image = Image.frombytes("RGB", (entry["width"], entry["height"]), pixels.read(entry["bytes"]))
                image = ImageOps.contain(image, (width, height))
                canvas = Image.new("RGB", (width, height))
                canvas.paste(image, ((width - image.width) // 2, (height - image.height) // 2))
                frame = av.VideoFrame.from_image(canvas)
                frame.time_base = Fraction(1, 1000)
                frame.pts = round((entry["monotonic"] - origin) * 1000)
                packets = video.encode(frame)
            else:
                pcm.setpos(entry["offset"] // 2)
                values = np.frombuffer(pcm.readframes(entry["bytes"] // 2), dtype="<i2").reshape(1, -1)
                frame = av.AudioFrame.from_ndarray(values, format="s16", layout="mono")
                frame.sample_rate, frame.time_base, frame.pts = 16000, Fraction(1, 16000), entry["offset"] // 2
                packets = [packet for converted in resampler.resample(frame) for packet in audio.encode(converted)]
            for packet in packets:
                output.mux(packet)
        for converted in resampler.resample(None):
            for packet in audio.encode(converted):
                output.mux(packet)
        for stream in (video, audio):
            for packet in stream.encode(None):
                output.mux(packet)
    print("Received avatar recording:", args.prefix + "-received.mp4")


if __name__ == "__main__":
    main()
