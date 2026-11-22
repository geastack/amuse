"""Required native A/V bridge for the S3. Never creates or terminates hosted rooms.

Run with a Python environment containing daily-python and Pillow. The firmware
owns hosted lifecycle. The laptop is the sole Daily client and relays audio/video
over separate native connections; --video-format selects H264, JPEG or raw RGB565.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import struct
from array import array
import contextlib
import ctypes
import io
import json
import logging
from logging.handlers import QueueHandler, QueueListener
import os
import queue
import secrets
import shlex
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from daily import CallClient, CustomAudioSource, CustomAudioTrack, Daily, EventHandler
from PIL import Image, ImageOps
import numpy as np
import av
from fractions import Fraction

from playback_buffer import PlaybackBuffer
from media_recording import MediaRecording
from opening_microphone_gate import OpeningMicrophoneGate
from microphone_gain import MicrophoneGain
from server_echo_canceller import ServerEchoCanceller

LOG = logging.getLogger("video-bridge")
_set_audio_qos = None
if sys.platform == "darwin":
    _set_audio_qos = ctypes.CDLL(None).pthread_set_qos_class_self_np
    _set_audio_qos.argtypes = [ctypes.c_uint, ctypes.c_int]
    _set_audio_qos.restype = ctypes.c_int


def prioritize_audio_thread() -> None:
    if not _set_audio_qos:
        return
    # Public Darwin pthread QoS, not a process-wide scheduling override.
    # An SDK thread with an existing real-time policy can reject this with EPERM.
    result = _set_audio_qos(0x21, 0)  # QOS_CLASS_USER_INTERACTIVE
    LOG.info("Audio thread QoS status=%d", result)


class AudioTiming:
    """Thread-owned counters; report outside media queue/socket locks."""
    def __init__(self, label: str):
        self.label = label
        self.reported = time.monotonic()
        self.last: float | None = None
        self.packets = self.bytes = 0
        self.max_gap = self.max_work = 0.0
        self.energy = self.samples = self.peak = 0

    def record(self, size: int, started: float, pcm: bytes | None = None) -> None:
        if pcm is not None:
            values = np.frombuffer(pcm, dtype="<i2").astype(np.int64)
            self.energy += int(values @ values)
            self.samples += len(values)
            self.peak = max(self.peak, int(np.max(np.abs(values), initial=0)))
        now = time.monotonic()
        if self.last is not None:
            self.max_gap = max(self.max_gap, started - self.last)
        self.last = started
        self.max_work = max(self.max_work, now - started)
        self.packets += 1
        self.bytes += size
        if now - self.reported >= 2:
            LOG.info("%s packets=%d bytes=%d span_ms=%.1f max_gap_ms=%.1f max_work_ms=%.1f",
                     self.label, self.packets, self.bytes, (now - self.reported) * 1000,
                     self.max_gap * 1000, self.max_work * 1000)
            if self.samples:
                LOG.info("%s signal rms=%.1f peak=%d samples=%d", self.label,
                         (self.energy / self.samples) ** .5, self.peak, self.samples)
            self.reported = now
            self.packets = self.bytes = 0
            self.max_gap = self.max_work = 0.0
            self.energy = self.samples = self.peak = 0


class OpeningAudioProbe:
    """Eight seconds of source levels, never audio content or microphone data."""
    def __init__(self):
        self.started: float | None = None
        self.previous: float | None = None
        self.energy = self.samples = 0
        self.levels: list[int] = []
        self.packet_levels: list[int] = []
        self.gaps: list[float] = []
        self.done = False

    def record(self, pcm: bytes, now: float) -> None:
        if self.done:
            return
        values = np.frombuffer(pcm, dtype="<i2").astype(np.int64)
        energy = int(values @ values)
        if self.started is None:
            if not len(values) or energy < len(values) * 100 ** 2:
                return
            self.started = now
        if self.previous is not None:
            self.gaps.append(round((now - self.previous) * 1000, 1))
        self.previous = now
        self.packet_levels.append(round((energy / len(values)) ** .5))
        self.energy += energy
        self.samples += len(values)
        if self.samples >= 1600:
            self.levels.append(round((self.energy / self.samples) ** .5))
            self.energy = self.samples = 0
        if len(self.levels) >= 80:
            self.done = True
            LOG.info("Opening source PCM rms_100ms=%s callback_max_gap_ms=%.1f elapsed_ms=%.1f",
                     self.levels, max(self.gaps, default=0), (now - self.started) * 1000)
            LOG.info("Opening source PCM rms_20ms=%s", self.packet_levels)


def exact_frame(image: Image.Image, width: int, height: int) -> Image.Image:
    """Crop/pad at 1:1 pixels. No device or laptop resampling."""
    left = max(0, (image.width - width) // 2)
    top = max(0, (image.height - height) // 2)
    cropped = image.crop((left, top, min(image.width, left + width), min(image.height, top + height)))
    result = Image.new("RGB", (width, height), "white")
    result.paste(cropped, ((width - cropped.width) // 2, (height - cropped.height) // 2))
    return result


def display_frame(image: Image.Image, width: int, height: int,
                  fit: str = "cover", background: str = "#ffffff") -> Image.Image:
    """Prepare exact panel pixels upstream; the app only blits these frames.

    Contain matches the offline character portraits. Daily receive-layer changes
    cannot change the displayed scale.
    """
    source = image.convert("RGB")
    if fit == "contain":
        resized = ImageOps.contain(source, (width, height), method=Image.Resampling.LANCZOS)
        result = Image.new("RGB", (width, height), background)
        result.paste(resized, ((width - resized.width) // 2, (height - resized.height) // 2))
        return result
    return ImageOps.fit(source, (width, height), method=Image.Resampling.LANCZOS)


def validate_framing(fit: str, background: str) -> None:
    if fit not in ("cover", "contain") or not isinstance(background, str) or len(background) != 7 or background[0] != "#":
        raise ValueError("Invalid video framing")
    try:
        int(background[1:], 16)
    except ValueError:
        raise ValueError("Invalid video background") from None


def encode(image: Image.Image, quality: int = 64) -> bytes:
    for quality in dict.fromkeys(max(16, quality - step) for step in (0, 10, 20, 28)):
        output = io.BytesIO()
        image.save(output, "JPEG", quality=quality, optimize=True)
        data = output.getvalue()
        if len(data) <= 65536:
            return data
    raise ValueError("JPEG exceeds native frame budget")


def validate_dimensions(width: int, height: int, video_format: str) -> None:
    """Use the requesting display's pixel size within the native decoder limit."""
    if type(width) is not int or type(height) is not int or not (1 <= width <= 512 and 1 <= height <= 512):
        raise ValueError("Invalid native display dimensions")
    if video_format == "h264" and (width % 2 or height % 2):
        raise ValueError("H264 requires even dimensions")


def encode_rgb565(image: Image.Image, byte_order: str) -> bytes:
    """Quantize once on the laptop; transmit the panel's packed byte order."""
    rgb = np.asarray(image, dtype=np.uint16)
    pixels = ((rgb[:, :, 0] >> 3) << 11) | ((rgb[:, :, 1] >> 2) << 5) | (rgb[:, :, 2] >> 3)
    return pixels.astype(">u2" if byte_order == "be" else "<u2", copy=False).tobytes()


class H264Encoder:
    """Native libx264 baseline, one reference and a half-second recovery GOP."""
    def __init__(self, width: int, height: int):
        self.codec = av.CodecContext.create("libx264", "w")
        self.codec.width, self.codec.height = width, height
        self.codec.pix_fmt = "yuv420p"
        self.codec.time_base = Fraction(1, 10)
        self.codec.framerate = Fraction(10, 1)
        self.codec.thread_count = 1
        self.codec.options = {
            "preset": "veryfast", "tune": "zerolatency", "profile": "baseline", "crf": "23",
            "x264-params": "keyint=5:min-keyint=5:scenecut=0:repeat-headers=1:aud=1:ref=1:cabac=0:"
                           "bframes=0:slices=1:threads=1:colormatrix=smpte170m:fullrange=off",
        }
        self.sequence = 0

    def encode(self, image: Image.Image) -> bytes:
        frame = av.VideoFrame.from_image(image)
        frame.pts = self.sequence
        frame.time_base = Fraction(1, 10)
        self.sequence += 1
        packets = self.codec.encode(frame)
        if len(packets) != 1:
            raise ValueError("Expected one immediate H264 picture")
        encoded = bytes(packets[0])
        if len(encoded) > 262144:
            raise ValueError("H264 access unit exceeds native frame budget")
        return encoded


class Observer(EventHandler):
    def __init__(self, width: int, height: int, video_format: str = "jpeg",
                 fit: str = "cover", background: str = "#ffffff",
                 recording: MediaRecording | None = None,
                 diagnostic_silent_mic: bool = False,
                 diagnostic_hold_opening_video: bool = False,
                 warmup_before_publishing: bool = True,
                 microphone_gain_db: float = 0.0,
                 server_aec: bool = False, aec_delay_ms: int = 200,
                 microphone_auto_gain: bool = False,
                 capture_supplies_clock: bool = False):
        super().__init__()
        self.recording = recording
        self.diagnostic_silent_mic = diagnostic_silent_mic
        self.diagnostic_hold_opening_video = diagnostic_hold_opening_video
        self.warmup_before_publishing = warmup_before_publishing
        self.microphone_publishing_started = not warmup_before_publishing
        self.opening_microphone_gate = OpeningMicrophoneGate()
        self.microphone_gain = MicrophoneGain(microphone_gain_db, microphone_auto_gain)
        self.microphone_gain_db = microphone_gain_db
        self.last_microphone_gain_report = 0.0
        self.server_echo_canceller = ServerEchoCanceller(aec_delay_ms) if server_aec else None
        self.microphone_noise_suppressor = None
        self.microphone_noise_level = -1
        self.experiment_events = []
        self.experiment_sequence = 0
        self.experiment_video_fps = None
        self.experiment_last_video_at = 0.0
        self.experiment_speaker_rms = 0.0
        self.experiment_last_voice_ms = 0
        self.barge_in_hold = None
        self.last_playback_voice_at = 0.0
        if width == 368 and height == 448:
            from pywebrtc_audio import NoiseSuppressor
            self.microphone_noise_suppressor = NoiseSuppressor(sample_rate=16000, level=2)
            self.microphone_noise_level = 2
        self.width, self.height = width, height
        self.video_format = video_format
        self.fit, self.background = fit, background
        self.content_type = ("image/jpeg" if video_format == "jpeg" else
                             "video/h264" if video_format == "h264" else "application/x-" + video_format)
        self.client: CallClient | None = None
        # Warm capture supplies silence on its own ADC clock during the
        # opening gate. Both Audio Lab boards capture from startup; ordinary
        # 2.06 firmware still needs SDK silence until it opens its microphone.
        self.microphone = CustomAudioSource(16000, 1,
            not (capture_supplies_clock or (width == 368 and height == 448)))
        self.microphone_track = CustomAudioTrack(self.microphone)
        self.attached: set[str] = set()
        self.condition = threading.Condition()
        self.pending: tuple[bytes, int, int, float] | None = None
        self.frame: tuple[int, bytes, int] | None = None
        self.sequence = 0
        self.video_consumed = 0
        self.closed = False
        self.claimed = False
        self.audio_claimed = False
        self.audio_ready = False
        self.playback = PlaybackBuffer(0.0)
        self.audio_timing = AudioTiming(f"Daily PCM receive {width}x{height}")
        self.opening_audio = OpeningAudioProbe()
        self.audio_thread_id: int | None = None
        self.audio_format: tuple | None = None
        self.started = time.monotonic()
        self.last_frame = 0.0
        self.last_network_report = 0.0
        self.source_size: tuple[int, int] | None = None
        self.encoder = threading.Thread(target=self.encode_frames, daemon=True)
        self.encoder.start()

    def attach(self, participant: dict) -> None:
        identity = participant.get("id")
        if not self.client or not identity or identity in self.attached or participant.get("info", {}).get("isLocal"):
            return
        self.attached.add(identity)
        self.client.set_video_renderer(identity, self.video, color_format="RGB")
        self.client.set_audio_renderer(identity, self.audio, sample_rate=16000, callback_interval_ms=20)

    def on_participant_joined(self, participant: dict) -> None:
        self.attach(participant)

    def on_participant_updated(self, participant: dict) -> None:
        if not participant.get("info", {}).get("isLocal"):
            LOG.info("Remote media states=%s", {key: value.get("state")
                     for key, value in participant.get("media", {}).items() if isinstance(value, dict)})
        self.attach(participant)

    def on_network_stats_updated(self, stats: dict) -> None:
        # PCM render callbacks include WebRTC's recovered/concealed output;
        # their regular cadence is not proof that RTP arrived without loss.
        # Retain only numeric network counters, never participant/room data.
        if time.monotonic() - self.started > 30:
            return
        latest = stats.get("stats", {}).get("latest", {})
        counters = {name: value for name, value in latest.items()
                    if name in ("timestamp", "receiveBitsPerSecond", "sendBitsPerSecond",
                                "totalRecvPacketLoss", "totalSendPacketLoss",
                                "videoRecvBitsPerSecond", "videoRecvPacketLoss")
                    and isinstance(value, (int, float))}
        LOG.info("Opening Daily receive network=%s", counters)

    def on_app_message(self, message: dict, sender: str) -> None:
        if not isinstance(message, dict):
            return
        with self.condition:
            hold = getattr(self, "barge_in_hold", None)
            if hold:
                hold.provider(message)
            self.experiment_sequence = getattr(self, "experiment_sequence", 0) + 1
            self.experiment_events = getattr(self, "experiment_events", [])
            self.experiment_events.append({"sequence": self.experiment_sequence,
                                           "time": int(time.time() * 1000), "message": message})
            self.experiment_events = self.experiment_events[-100:]
        LOG.info("Avatar event=%s", message.get("event", message.get("type", "unknown")))
        if self.recording:
            self.recording.record("avatar-event", message, time.monotonic())
        self.enqueue_audio(json.dumps({"event": "avatar", "from": sender, "data": message}, separators=(",", ":")))

    def enqueue_audio(self, message: str, captured_at: float | None = None, pcm_bytes: int = 0) -> None:
        with self.condition:
            if self.closed:
                return
            try:
                self.playback.push_audio(message, captured_at if captured_at is not None else time.monotonic(), pcm_bytes)
            except ValueError:
                LOG.error("Audio bridge queue overflow; connection will close rather than truncate speech")
                self.closed = True
                self.condition.notify_all()
                return
            self.condition.notify_all()

    def microphone_frames(self, pcm: bytes) -> bytes:
        if self.diagnostic_silent_mic:
            return bytes(len(pcm))
        suppressor = getattr(self, "microphone_noise_suppressor", None)
        cleaned = pcm
        if suppressor:
            # Train the noise estimate throughout warm capture, including the
            # protected opening. Gate publication after processing, not its state.
            cleaned = suppressor.process(np.frombuffer(pcm, dtype="<i2")).astype(
                "<i2", copy=False).tobytes()
        with self.condition:
            forwarded = self.opening_microphone_gate.microphone(cleaned)
        forwarded = self.microphone_gain.apply(forwarded)
        with self.condition:
            hold = getattr(self, "barge_in_hold", None)
            if hold and hold.microphone(forwarded, self.opening_microphone_gate.complete,
                                         time.monotonic() - self.last_playback_voice_at < .3):
                LOG.info("Microphone speech detected; holding local speaker pending new user turn")
                if self.recording:
                    self.recording.record("barge-in-hold", {"active": True,
                                          "probability": hold.probability,
                                          "echo_correlation": hold.echo_correlation}, time.monotonic())
        return forwarded

    def audio(self, participant: str, data, source: str) -> None:
        # ctypes/native callbacks can recreate Python thread-local state for
        # every call. Cache the real OS thread ID on this observer instead.
        thread_id = threading.get_native_id()
        if thread_id != self.audio_thread_id:
            self.audio_thread_id = thread_id
            prioritize_audio_thread()
        started = time.monotonic()
        format = (source, data.bits_per_sample, data.num_channels)
        if format != self.audio_format:
            self.audio_format = format
            LOG.info("Daily PCM source=%s bits=%s channels=%s", *format)
        if data.bits_per_sample != 16 or data.num_channels not in (1, 2):
            return
        pcm = bytes(data.audio_frames)
        if not pcm:
            return
        if data.num_channels == 2:
            samples = array("h")
            samples.frombytes(pcm)
            pcm = array("h", ((samples[i] + samples[i + 1]) // 2 for i in range(0, len(samples), 2))).tobytes()
        if self.recording:
            self.recording.record("source-pcm", pcm, started)
        # Daily renders digital silence while the avatar's camera starts. It
        # is not speech to preload: buffering it can exhaust the queue before
        # the first picture, and would delay the actual greeting by seconds.
        # Once the clock exists, preserve every chunk (including silent pauses).
        with self.condition:
            if self.playback.origin is None and not any(pcm):
                return
        self.enqueue_audio('{"pcm":"' + base64.b64encode(pcm).decode("ascii") + '"}', started, len(pcm))
        self.audio_timing.record(len(pcm), started, pcm)
        self.opening_audio.record(pcm, started)

    def video(self, participant: str, frame, source: str) -> None:
        now = time.monotonic()
        pixels = bytes(frame.buffer) if self.recording else None
        if self.recording:
            self.recording.record("source-video", pixels, now,
                                  width=frame.width, height=frame.height)
        with self.condition:
            # Time buckets retain 20 fps from a 30 fps source. A minimum 49 ms
            # interval would reject every other source frame, reducing it to 15.
            fps = 10 if self.video_format == "h264" else 20
            if self.closed or int(now * fps) == int(self.last_frame * fps):
                return
            self.last_frame = now
            size = (frame.width, frame.height)
            if size != self.source_size:
                LOG.info("Video source resolution=%dx%d; fixed display=%dx%d", *size, self.width, self.height)
                self.source_size = size
            # SDK callback buffers expire after return; copy once on the laptop.
            self.pending = (pixels if pixels is not None else bytes(frame.buffer), frame.width, frame.height, now)
            self.condition.notify_all()

    def arm_playback(self, now: float) -> None:
        was_armed = self.playback.playback_at is not None
        self.playback.arm(now, self.audio_ready and self.claimed)
        if not was_armed and self.playback.playback_at is not None:
            LOG.info("A/V delay disabled: bridge audio=0 ms, device startup=0 ms, video=0 ms; playback ready")
            self.condition.notify_all()

    def encode_frames(self) -> None:
        h264 = H264Encoder(self.width, self.height) if self.video_format == "h264" else None
        first_frame_at = None
        last_quality = None
        held_opening_video = False
        while True:
            with self.condition:
                # Drop stale source images before encoding. Never omit an encoded
                # P-frame: the next picture can reference it. One in-flight AU.
                self.condition.wait_for(lambda: self.closed or (self.pending is not None and
                    (not h264 or self.video_consumed == self.sequence)))
                if self.closed:
                    return
                now = time.monotonic()
                if self.client and now - self.started < 30 and now - self.last_network_report >= 2:
                    self.last_network_report = now
                    self.on_network_stats_updated(self.client.get_network_stats())
                pending, self.pending = self.pending, None
                # Deliver one still to establish the native video track and
                # shared playback clock. Then isolate greeting audio from JPEG
                # decode/display load, retaining only the latest source image.
                if (self.diagnostic_hold_opening_video and self.sequence and
                        not self.opening_microphone_gate.complete):
                    if not held_opening_video:
                        LOG.info("Diagnostic: holding video after first frame during opening speech")
                        held_opening_video = True
                    continue
                if held_opening_video:
                    LOG.info("Diagnostic: opening finished; resuming live video")
                    held_opening_video = False
            pixels, width, height, captured_at = pending
            if first_frame_at is None:
                first_frame_at = captured_at
            if (self.warmup_before_publishing and not self.microphone_publishing_started and
                    captured_at - first_frame_at >= 1 and self.client):
                self.microphone_publishing_started = True
                # Hosted greetings begin when the learner publishes. Starting
                # that publication during avatar cold start inserted silence
                # after its first audio chunk. Warm idle video before greeting.
                LOG.info("Video warmed for one second; publishing silent learner track")
                self.client.update_publishing({"microphone": {"isPublishing": True}})
            fps = getattr(self, "experiment_video_fps", None)
            if self.sequence and fps is not None:
                # A short, bounded startup burst lets the native player attach
                # before the avatar freezes. Never keep decoding idle video.
                effective_fps = 2 if fps == 0 and self.sequence < 3 else fps
                if effective_fps == 0 or captured_at - self.experiment_last_video_at < 1.0 / effective_fps:
                    continue
            self.experiment_last_video_at = captured_at
            # Codec/display initialization and first PCM playback coincide at
            # startup. Reduce JPEG work/packet size for two seconds, then keep
            # the established picture quality. Dimensions and media deadlines
            # do not change; each JPEG is independently decodable.
            jpeg_quality = 40 if captured_at - first_frame_at < 2 else 64
            if self.video_format == "jpeg" and jpeg_quality != last_quality:
                LOG.info("Native JPEG quality=%d; fixed display=%dx%d", jpeg_quality, self.width, self.height)
                last_quality = jpeg_quality
            try:
                source = Image.frombytes("RGB", (width, height), pixels)
                image = (display_frame(source, self.width, self.height, self.fit, self.background)
                         if self.video_format in ("jpeg", "h264")
                         else exact_frame(source, self.width, self.height))
                encoded = (h264.encode(image) if h264 else encode(image, jpeg_quality) if self.video_format == "jpeg"
                           else encode_rgb565(image, self.video_format[-2:]))
            except ValueError:
                continue
            with self.condition:
                if self.closed:
                    return
                self.sequence += 1
                self.frame = (self.sequence, encoded, int((captured_at - self.started) * 1000))
                self.playback.push_video(self.frame, captured_at, dependent=bool(h264))
                self.condition.notify_all()

    def join(self, url: str, token: str) -> None:
        self.room_url = url
        self.client = CallClient(event_handler=self)
        self.client.set_user_name("Gea video observer")
        self.client.update_subscription_profiles({"base": {
            "camera": "subscribed", "microphone": "subscribed",
            "screenAudio": "unsubscribed", "screenVideo": "unsubscribed",
        }})
        done = threading.Event()
        result: list = []

        def joined(*values):
            result.extend(values)
            done.set()

        self.client.join(url, meeting_token=token, completion=joined, client_settings={
            "inputs": {"camera": False, "microphone": {"isEnabled": True,
                "settings": {"customTrack": {"id": self.microphone_track.id}}}},
            "publishing": {"camera": False, "microphone": {"isPublishing": not self.warmup_before_publishing,
                "sendSettings": {"channelConfig": "mono", "bitrate": 64000}}},
        })
        if not done.wait(10) or (result and result[-1]):
            raise RuntimeError("Video observer could not join")
        for participant in self.client.participants().values():
            self.attach(participant)

    def close(self) -> None:
        with self.condition:
            self.closed = True
            self.pending = self.frame = None
            self.playback.clear()
            self.condition.notify_all()
        client, self.client = self.client, None
        if client:
            done = threading.Event()
            with contextlib.suppress(Exception):
                client.leave(completion=lambda *args: done.set())
                done.wait(2)
            client.release()
        self.encoder.join(timeout=2)
        if self.recording:
            self.recording.close()


class Bridge(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address: tuple[str, int], token: str, video_format: str = "jpeg",
                 record_prefix: str | None = None, diagnostic_silent_mic: bool = False,
                 diagnostic_hold_opening_video: bool = False,
                 warmup_before_publishing: bool = True,
                 microphone_gain_db: float = 0.0,
                 server_aec: bool = False, aec_delay_ms: int = 200,
                 microphone_auto_gain: bool = False):
        MicrophoneGain(microphone_gain_db)
        super().__init__(address, Handler)
        self.token = token
        self.video_format = video_format
        self.record_prefix = record_prefix
        self.diagnostic_silent_mic = diagnostic_silent_mic
        self.diagnostic_hold_opening_video = diagnostic_hold_opening_video
        self.warmup_before_publishing = warmup_before_publishing
        self.microphone_gain_db = microphone_gain_db
        self.microphone_auto_gain = microphone_auto_gain
        self.server_aec = server_aec
        self.aec_delay_ms = aec_delay_ms
        self.streams: dict[str, Observer] = {}
        self.lock = threading.Lock()

    def remove(self, identity: str) -> None:
        with self.lock:
            observer = self.streams.pop(identity, None)
        if observer:
            observer.close()
            LOG.info("Video observer closed")


class Handler(BaseHTTPRequestHandler):
    server: Bridge
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        # URL stream capabilities and Daily credentials must not enter logs.
        pass

    def json(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        if not secrets.compare_digest(self.headers.get("Authorization", ""), "Bearer " + self.server.token):
            self.json(401, {"error": "Unauthorized"})
            return
        body = {}
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 8192:
                raise ValueError("Invalid body length")
            self.connection.settimeout(12)
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                body = {}
                raise ValueError("Expected an object")
            if self.path == "/stop":
                identity = body.get("stream_id")
                if not isinstance(identity, str):
                    raise ValueError("Invalid stream")
                self.server.remove(identity)
                self.json(200, {"closed": True})
                return
            if self.path == "/experiment/audio":
                if not getattr(self.server, "experiment_controls", False):
                    self.json(404, {"error": "Experiment controls disabled"})
                    return
                room_url = body.get("room_url")
                with self.server.lock:
                    observer = next((item for item in self.server.streams.values()
                                     if getattr(item, "room_url", None) == room_url and not item.closed), None)
                if observer is None:
                    self.json(404, {"error": "No active observer for this room"})
                    return
                # Validate the complete patch before changing any setting or
                # sending a prompt; a rejected request must have no side effects.
                if "prompt" in body and (not isinstance(body["prompt"], str) or
                                         not 1 <= len(body["prompt"]) <= 4096):
                    raise ValueError("Invalid prompt")
                if "video_fps" in body and (type(body["video_fps"]) is not int or
                                            not 0 <= body["video_fps"] <= 30):
                    raise ValueError("Invalid frame rate")
                if "noise_level" in body and (type(body["noise_level"]) is not int or
                                             body["noise_level"] not in (-1, 0, 1, 2, 3)):
                    raise ValueError("Invalid noise level")
                if "barge_in" in body and type(body["barge_in"]) is not bool:
                    raise ValueError("Invalid barge-in setting")
                if "microphone_gain_db" in body and (
                        type(body["microphone_gain_db"]) not in (int, float) or
                        not 0 <= body["microphone_gain_db"] <= 12):
                    raise ValueError("Invalid microphone gain")
                if "microphone_gain_db" in body:
                    gain = body["microphone_gain_db"]
                    current = observer.microphone_gain
                    replacement = MicrophoneGain(gain, current.processor is not None)
                    with observer.condition:
                        observer.microphone_gain = replacement
                        observer.microphone_gain_db = gain
                if "barge_in" in body:
                    from barge_in import BargeInHold
                    hold = BargeInHold() if body["barge_in"] else None
                    with observer.condition:
                        observer.barge_in_hold = hold
                if "prompt" in body:
                    prompt = body["prompt"]
                    if not isinstance(prompt, str) or not 1 <= len(prompt) <= 4096:
                        raise ValueError("Invalid prompt")
                    observer.client.send_app_message({"event": "chat-msg", "name": "Experiment",
                                                      "message": prompt}, completion=lambda *args: None)
                if "video_fps" in body:
                    fps = body["video_fps"]
                    if type(fps) is not int or not 0 <= fps <= 30:
                        raise ValueError("Invalid frame rate")
                    observer.experiment_video_fps = fps
                if "noise_level" in body:
                    level = body["noise_level"]
                    if type(level) is not int or level not in (-1, 0, 1, 2, 3):
                        raise ValueError("Invalid noise level")
                    from pywebrtc_audio import NoiseSuppressor
                    suppressor = None if level == -1 else NoiseSuppressor(sample_rate=16000, level=level)
                    with observer.condition:
                        observer.microphone_noise_suppressor = suppressor
                        observer.microphone_noise_level = level
                self.json(200, {"noise_level": observer.microphone_noise_level,
                                "microphone_gain_db": getattr(observer, "microphone_gain_db", 0.0),
                                "barge_in": getattr(observer, "barge_in_hold", None) is not None,
                                "speaker_held": bool(getattr(observer, "barge_in_hold", None) and observer.barge_in_hold.active),
                                "barge_in_triggers": observer.barge_in_hold.triggers if getattr(observer, "barge_in_hold", None) else 0,
                                "video_fps": getattr(observer, "experiment_video_fps", None),
                                "speaker_rms": getattr(observer, "experiment_speaker_rms", 0.0),
                                "last_voice_ms": getattr(observer, "experiment_last_voice_ms", 0),
                                "microphone_ready": observer.opening_microphone_gate.complete,
                                "events": getattr(observer, "experiment_events", [])})
                return
            if self.path != "/streams":
                self.json(404, {"error": "Not found"})
                return
            url, token = body["room_url"], body["token"]
            parsed = urlparse(url)
            # Only actual Daily rooms; do not turn the bridge into a URL proxy.
            if parsed.scheme != "https" or not parsed.hostname or not parsed.hostname.endswith(".daily.co") or parsed.username or parsed.port or parsed.query or not isinstance(token, str):
                raise ValueError("Invalid Daily room")
            width, height = body["width"], body["height"]
            validate_dimensions(width, height, self.server.video_format)
            fit, background = body.get("fit", "cover"), body.get("background", "#ffffff")
            validate_framing(fit, background)
            with self.server.lock:
                identity = secrets.token_hex(24)
                prefix = self.server.record_prefix
                recording = (MediaRecording(Path(prefix + "-" + time.strftime("%Y%m%dT%H%M%S")
                                                 + "-" + identity[:8]),
                                            seconds=0 if getattr(self.server, "experiment_controls", False) else 45)
                             if prefix else None)
                observer = Observer(width, height, self.server.video_format, fit, background, recording,
                                    self.server.diagnostic_silent_mic,
                                    self.server.diagnostic_hold_opening_video,
                                    self.server.warmup_before_publishing,
                                    self.server.microphone_gain_db,
                                    self.server.server_aec, self.server.aec_delay_ms,
                                    self.server.microphone_auto_gain,
                                    getattr(self.server, "experiment_controls", False))
                if getattr(self.server, "experiment_controls", False):
                    observer.experiment_video_fps = 0
                self.server.streams[identity] = observer
            try:
                observer.join(url, token)
            except Exception:
                self.server.remove(identity)
                raise
            self.json(200, {"stream_id": identity})
            LOG.info("Joined existing hosted room; native video=%dx%d %s fit=%s background=%s, PCM audio=16000Hz mono", width, height, observer.video_format, fit, background)
            # A canceled POST/firmware reset must not leave an unused observer.
            def expire_unused():
                if not observer.claimed:
                    self.server.remove(identity)
            timer = threading.Timer(30, expire_unused)
            timer.daemon = True
            timer.start()
        except (KeyError, ValueError, TypeError) as error:
            LOG.warning("Invalid bridge request: %s; dimensions=%sx%s fit=%s background=%s",
                        type(error).__name__, body.get("width"), body.get("height"),
                        body.get("fit"), body.get("background"))
            self.json(400, {"error": "Invalid request"})
        except Exception:
            LOG.error("Video observer connection failed")
            self.json(502, {"error": "Video observer connection failed"})

    def do_GET(self) -> None:
        if self.path == "/health":
            self.json(200, {"ready": True, "video_format": self.server.video_format,
                            "microphone_gain_db": self.server.microphone_gain_db,
                            "microphone_auto_gain": self.server.microphone_auto_gain,
                            "server_aec": self.server.server_aec,
                            "aec_reference_delay_ms": self.server.aec_delay_ms})
            return
        if self.path.startswith("/streams/") and self.path.endswith("/audio"):
            self.audio_socket(self.path[len("/streams/"):-len("/audio")])
            return
        identity = self.path.removeprefix("/streams/")
        with self.server.lock:
            observer = self.server.streams.get(identity)
            if observer and not observer.claimed:
                observer.claimed = True
            else:
                observer = None
        if not observer:
            self.json(404, {"error": "Unknown or already claimed stream"})
            return
        try:
            self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 32768)
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.connection.settimeout(5)
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=gea-frame")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            LOG.info("Native video socket connected; format=%s", observer.video_format)
            sequence = 0
            transferred = 0
            first_sent = time.monotonic()
            last_write = first_sent
            while True:
                with observer.condition:
                    frame = None
                    while not observer.closed:
                        observer.arm_playback(time.monotonic())
                        frame = observer.playback.take_video(time.monotonic(), dependent=observer.video_format == "h264")
                        if frame:
                            break
                        # Bound startup and a dead upstream without a paid room owner.
                        if time.monotonic() - (observer.last_frame or observer.started) > (15 if sequence else 150):
                            return
                        if (sequence and (observer.experiment_video_fps == 0 or
                                (observer.diagnostic_hold_opening_video and
                                 not observer.opening_microphone_gate.complete)) and
                                time.monotonic() - last_write >= 1):
                            break
                        observer.condition.wait(timeout=min(1.0, observer.playback.video_wait(time.monotonic())))
                    if observer.closed:
                        return
                    if frame:
                        sequence, encoded, timestamp = frame
                if not frame:
                    # Empty multipart lines keep HTTP reads alive without a
                    # frame, decoder invocation, or framebuffer update.
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()
                    last_write = time.monotonic()
                    continue
                header = f"--gea-frame\r\nContent-Type: {observer.content_type}\r\nContent-Length: {len(encoded)}\r\nX-Timestamp-Ms: {timestamp}\r\nX-Width: {observer.width}\r\nX-Height: {observer.height}\r\n\r\n".encode()
                # Match Hello Maestro's single write per picture. Separate
                # boundary/body/trailer writes can stall behind delayed ACKs.
                packet = header + encoded + b"\r\n"
                self.wfile.write(packet)
                self.wfile.flush()
                last_write = time.monotonic()
                with observer.condition:
                    observer.video_consumed = sequence
                    observer.condition.notify_all()
                transferred += len(encoded)
                if sequence == 1 or time.monotonic() - first_sent >= 2:
                    elapsed = max(0.001, time.monotonic() - first_sent)
                    LOG.info("Video transfer format=%s source_frame=%d bytes=%d rate_mbps=%.2f",
                        observer.video_format, sequence, transferred, transferred * 8 / elapsed / 1000000)
                    if sys.platform == "darwin":
                        # Public tcp_connection_info ABI from macOS netinet/tcp.h.
                        # Inspect counters only; never record payloads or room tokens.
                        with contextlib.suppress(OSError, struct.error):
                            tcp = struct.unpack_from("=10I", self.connection.getsockopt(
                                socket.IPPROTO_TCP, 0x106, 128), 12)
                            LOG.info("Video TCP rto_ms=%d cwnd=%d peer_window=%d send_buffer=%d rtt_ms=%d srtt_ms=%d",
                                tcp[0], tcp[3], tcp[4], tcp[5], tcp[7], tcp[8])
                    transferred = 0
                    first_sent = time.monotonic()
        except (ConnectionError, OSError, TimeoutError) as error:
            LOG.warning("Native video transport ended: %s", type(error).__name__)
        finally:
            self.close_connection = True
            self.server.remove(identity)

    def audio_socket(self, identity: str) -> None:
        with self.server.lock:
            observer = self.server.streams.get(identity)
            if observer and not observer.audio_claimed:
                observer.audio_claimed = True
            else:
                observer = None
        key = self.headers.get("Sec-WebSocket-Key", "")
        if not observer or self.headers.get("Upgrade", "").lower() != "websocket" or not key:
            self.json(400, {"error": "Invalid audio connection"})
            return
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.connection.settimeout(5)
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        send_lock = threading.Lock()

        def send(opcode: int, payload: bytes) -> None:
            header = bytes([0x80 | opcode])
            if len(payload) < 126:
                header += bytes([len(payload)])
            else:
                header += b"\x7e" + struct.pack("!H", len(payload))
            with send_lock:
                self.wfile.write(header + payload)
                self.wfile.flush()

        def transmit() -> None:
            prioritize_audio_thread()
            timing = AudioTiming(f"Audio socket send {observer.width}x{observer.height}")
            next_ping = time.monotonic() + 2
            try:
                while True:
                    with observer.condition:
                        while not observer.closed:
                            now = time.monotonic()
                            if now >= next_ping:
                                message = None
                                break
                            observer.arm_playback(now)
                            message = observer.playback.take_audio(now) if observer.audio_ready else None
                            if message is not None:
                                break
                            observer.condition.wait(timeout=min(1.0, next_ping - now,
                                observer.playback.audio_wait(now) if observer.audio_ready else 1.0))
                        if observer.closed:
                            return
                    if message is None:
                        # With hardware capture off there is no microphone
                        # uplink to keep the reader alive. Native WebSocket
                        # ping/pong does that without starting ADC or JS timers.
                        send(9, b"")
                        next_ping = time.monotonic() + 2
                        continue
                    payload = message.encode()
                    started = time.monotonic()
                    if message.startswith('{"pcm":"'):
                        original_pcm = base64.b64decode(message[8:-2])
                        with observer.condition:
                            hold = getattr(observer, "barge_in_hold", None)
                            was_held = bool(hold and hold.active)
                            delivered_pcm = hold.speaker(original_pcm) if hold else original_pcm
                            if was_held and not hold.active and observer.recording:
                                observer.recording.record("barge-in-hold", {"active": False}, started)
                        if delivered_pcm != original_pcm:
                            payload = ('{"pcm":"' + base64.b64encode(delivered_pcm).decode("ascii") + '"}').encode()
                    send(1, payload)
                    if message.startswith('{"pcm":"'):
                        pcm = delivered_pcm
                        if getattr(self.server, "experiment_controls", False):
                            samples = np.frombuffer(pcm, dtype="<i2").astype(np.float64)
                            observer.experiment_speaker_rms = float(np.sqrt(np.mean(samples * samples)))
                            if observer.experiment_speaker_rms > 200:
                                observer.experiment_last_voice_ms = int(time.time() * 1000)
                                observer.last_playback_voice_at = started
                        if observer.server_echo_canceller:
                            observer.server_echo_canceller.rendered(pcm, started)
                        with observer.condition:
                            opening_finished = observer.opening_microphone_gate.delivered(
                                pcm)
                        if opening_finished:
                            observer.enqueue_audio('{"event":"microphone-ready"}')
                            LOG.info("Opening speech finished; microphone enabled for full duplex")
                    if observer.recording:
                        observer.recording.record("sent", payload, started,
                                                  completed=time.monotonic())
                    timing.record(len(payload), started)
            except (ConnectionError, OSError, TimeoutError):
                with observer.condition:
                    observer.closed = True
                    observer.condition.notify_all()
                with contextlib.suppress(OSError):
                    self.connection.shutdown(socket.SHUT_RDWR)

        writer = threading.Thread(target=transmit, daemon=True)
        writer.start()

        def read(size: int) -> bytes:
            data = self.rfile.read(size)
            if len(data) != size:
                raise ConnectionError("Audio socket ended")
            return data

        try:
            prioritize_audio_thread()
            LOG.info("Native audio socket connected")
            microphone_timing = AudioTiming(f"Microphone Daily write {observer.width}x{observer.height}")
            while not observer.closed:
                first, second = read(2)
                opcode = first & 15
                if not first & 0x80 or not second & 0x80:
                    raise ValueError("Fragmented/unmasked audio WebSocket frame")
                size = second & 127
                if size == 126:
                    size = struct.unpack("!H", read(2))[0]
                elif size == 127:
                    raise ValueError("Audio WebSocket frame too large")
                if size > 8192:
                    raise ValueError("Audio WebSocket frame too large")
                mask = read(4)
                payload = bytes(byte ^ mask[i % 4] for i, byte in enumerate(read(size)))
                if opcode == 8:
                    with contextlib.suppress(OSError):
                        send(8, payload[:125])
                    return
                if opcode == 9:
                    send(10, payload)
                    continue
                if opcode == 10:
                    continue
                if opcode != 1:
                    raise ValueError("Expected text audio/control frame")
                message = json.loads(payload)
                if "pcm" in message:
                    pcm = base64.b64decode(message["pcm"], validate=True)
                    if not pcm or len(pcm) > 4096 or len(pcm) % 2:
                        raise ValueError("Invalid microphone PCM")
                    # A completion callback makes Daily's sender re-enter
                    # Python for every packet. Track destruction can then hold
                    # the GIL while joining a sender waiting for that same GIL,
                    # freezing even /health. The synchronous native write
                    # releases the GIL and blocks only this independent socket
                    # reader, never the video encoder or response audio writer.
                    started = time.monotonic()
                    if observer.recording:
                        observer.recording.record("microphone-pcm", pcm, started)
                    cleaned = (observer.server_echo_canceller.process(pcm, started)
                               if observer.server_echo_canceller else pcm)
                    if observer.recording and observer.server_echo_canceller:
                        observer.recording.record("server-aec-pcm", cleaned, started)
                    forwarded = observer.microphone_frames(cleaned)
                    if (observer.microphone_gain.processor is not None and
                            started - observer.last_microphone_gain_report >= 2):
                        observer.last_microphone_gain_report = started
                        gain_db = observer.microphone_gain.gain_db
                        LOG.info("Microphone AGC2 %dx%d gain=%.1f dB",
                                 observer.width, observer.height, gain_db)
                        if observer.recording:
                            observer.recording.record("microphone-gain", {"gain_db": gain_db}, started)
                    if observer.recording:
                        observer.recording.record("forwarded-microphone-pcm", forwarded, started)
                    observer.microphone.write_frames(forwarded)
                    microphone_timing.record(len(forwarded), started, forwarded)
                elif message.get("event") == "ready":
                    with observer.condition:
                        observer.audio_ready = True
                        observer.condition.notify_all()
                elif message.get("event") == "app-message" and observer.client:
                    observer.client.send_app_message(message["message"], completion=lambda *args: None)
        except (ConnectionError, OSError, TimeoutError, ValueError, KeyError, TypeError) as error:
            LOG.warning("Native audio transport ended: %s", type(error).__name__)
        finally:
            self.close_connection = True
            self.server.remove(identity)
            writer.join(timeout=2)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8780)
    parser.add_argument("--video-format", choices=("jpeg", "h264", "rgb565-be", "rgb565-le"), default="jpeg")
    parser.add_argument("--record-prefix", help="Opt-in file prefix for incoming video/audio, microphone and sent PCM")
    parser.add_argument("--microphone-gain-db", type=float, default=0.0,
                        help="Boost quiet post-AEC input by 0–12 dB with peak protection (default: 0)")
    parser.add_argument("--microphone-auto-gain", action="store_true",
                        help="Native WebRTC AGC2 after AEC and mute gates; at most 24 dB adaptive gain")
    parser.add_argument("--experiment-controls", action="store_true", help="Enable authenticated room-scoped live audio controls")
    parser.add_argument("--server-aec", action="store_true",
                        help="Run native WebRTC AEC3 on mic input using this device's speaker PCM")
    parser.add_argument("--aec-delay-ms", type=int, default=200,
                        help="Echo reference alignment, not playback buffering (default: 200 ms)")
    parser.add_argument("--diagnostic-silent-mic", action="store_true",
                        help="Controlled echo-isolation test only: publish silence, retain recorded board microphone")
    parser.add_argument("--diagnostic-hold-opening-video", action="store_true",
                        help="Controlled playback test: one still during greeting, live video afterward")
    parser.add_argument("--diagnostic-defer-publishing", action="store_true",
                        help=argparse.SUPPRESS)  # Older diagnostic launch commands now use the default.
    parser.add_argument("--diagnostic-publish-immediately", action="store_true",
                        help="Reproduce the old startup without avatar warmup; diagnostic only")
    args = parser.parse_args()
    try:
        MicrophoneGain(args.microphone_gain_db)
        if not 0 <= args.aec_delay_ms <= 1000:
            raise ValueError("Server AEC reference delay must be 0–1000 ms")
    except ValueError as error:
        parser.error(str(error))
    # Match the app's ignored .env, without sourcing shell code or printing keys.
    for line in (Path(__file__).parents[1] / ".env").read_text().splitlines():
        if line.strip() and not line.lstrip().startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            if key.strip() == "VIDEO_BRIDGE_TOKEN":
                words = shlex.split(value)
                os.environ.setdefault(key.strip(), words[0] if words else "")
    token = os.environ.get("VIDEO_BRIDGE_TOKEN", "")
    if len(token) < 32:
        raise SystemExit("Set VIDEO_BRIDGE_TOKEN in .env (at least 32 characters)")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    # Console/disk writes must not run on Daily's callback or audio socket
    # workers. QueueListener owns those potentially blocking writes.
    root = logging.getLogger()
    listener = QueueListener(queue.SimpleQueue(), *root.handlers)
    root.handlers = [QueueHandler(listener.queue)]
    listener.start()
    Daily.init()
    server = Bridge((args.host, args.port), token, args.video_format, args.record_prefix,
                    args.diagnostic_silent_mic, args.diagnostic_hold_opening_video,
                    not args.diagnostic_publish_immediately, args.microphone_gain_db,
                    args.server_aec, args.aec_delay_ms,
                    args.microphone_auto_gain)
    server.experiment_controls = args.experiment_controls
    LOG.info("Native A/V bridge listening on port %d; video=%s", args.port, args.video_format)
    LOG.info("Post-AEC microphone boost=%.1f dB with peak protection", args.microphone_gain_db)
    LOG.info("Microphone automatic gain=%s (native WebRTC AGC2)", args.microphone_auto_gain)
    LOG.info("Server AEC=%s reference alignment=%d ms", args.server_aec, args.aec_delay_ms)
    try:
        server.serve_forever()
    finally:
        for identity in list(server.streams):
            server.remove(identity)
        server.server_close()
        listener.stop()


if __name__ == "__main__":
    main()
