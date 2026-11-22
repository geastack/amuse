"""Record the physical board speaker alongside a bounded Gea media check."""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path

from acoustic_recording import AcousticRecording


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--microphone", default="Studio Display Microphone", help="CoreAudio input device name")
    parser.add_argument("--prefix", default=".gea/board-acoustic")
    parser.add_argument("--board", default="amoled")
    parser.add_argument("--browse-next", action="store_true")
    parser.add_argument("--regular-reply", action="store_true",
                        help="Request a story after the greeting; do not interrupt its reply")
    parser.add_argument("--regular-reply-overlap", action="store_true")
    parser.add_argument("--interruption-fixture", choices=["barge-in.wav", "two-plus-two.wav"], default="barge-in.wav")
    parser.add_argument("--fixture-volume", type=float, default=1)
    parser.add_argument("--overlap-delay-ms", type=int, default=1500)
    parser.add_argument("--primer-fixture", choices=["story-request.wav", "barge-in.wav", "two-plus-two.wav"])
    args = parser.parse_args()
    prefix = args.prefix + "-" + time.strftime("%Y%m%dT%H%M%S")
    metadata = {"wall_time": time.time(), "monotonic": time.monotonic(),
                "microphone": args.microphone, "board": args.board,
                "interruption_fixture": args.interruption_fixture,
                "fixture_volume": args.fixture_volume,
                "overlap_delay_ms": args.overlap_delay_ms}
    recorder = AcousticRecording(prefix, args.microphone)
    recorder.start()
    try:
        metadata["board_start_monotonic"] = time.monotonic()
        with Path(prefix + "-board.log").open("x") as board_log:
            result = subprocess.run([
                "node", "--env-file=.env", "--import", "tsx",
                "tools/check-board-media.ts", "--board=" + args.board,
                *(["--browse-next"] if args.browse_next else []),
                *(["--regular-reply"] if args.regular_reply else []),
                *(["--regular-reply-overlap"] if args.regular_reply_overlap else []),
                "--interruption-fixture=" + args.interruption_fixture,
                "--fixture-volume=" + str(args.fixture_volume),
                "--overlap-delay-ms=" + str(args.overlap_delay_ms),
                *(["--primer-fixture=" + args.primer_fixture] if args.primer_fixture else []),
            ], stdout=board_log, stderr=subprocess.STDOUT, timeout=100)
            metadata["fixture_exit"] = result.returncode
    finally:
        recorder.close()
        metadata["capture_end_monotonic"] = time.monotonic()
        metadata["microphone_statuses"] = recorder.statuses
        Path(prefix + "-clock.json").write_text(json.dumps(metadata, indent=2) + "\n")
    if args.regular_reply_overlap and args.interruption_fixture == "two-plus-two.wav":
        # A random/echo transcript must not turn this specific regression green.
        log = Path(prefix + "-board.log").read_text()
        room = re.search(r"Room created; joining ([a-zA-Z0-9-]+)", log)
        fixture = re.search(r"Regular reply interruption fixture started: \d+ ms wall= (\d+)", log)
        recognized = False
        answered = False
        source_active = False
        rendered_active = False
        if room and fixture:
            fixture_time = metadata["monotonic"] + int(fixture[1]) / 1000 - metadata["wall_time"]
            for recording in Path(".gea").glob("audio-drop-*-events.jsonl"):
                if recording.stat().st_mtime < metadata["wall_time"]:
                    continue
                rows = [json.loads(line) for line in recording.read_text().splitlines()]
                if not any(row["stream"] == "avatar-event" and
                           row["data"].get("session_id") == room[1] for row in rows):
                    continue
                turns = [row["data"].get("transcription", "") for row in rows
                         if row["stream"] == "avatar-event" and
                         row["data"].get("type") == "user_transcription" and
                         fixture_time <= row["monotonic"] <= fixture_time + 8]
                recognized = any(re.fullmatch(r"(?:what\s+is\s+)?(?:2|two)\s*(?:\+|plus)\s*(?:2|two)[?.!]*",
                                           text, re.I) for text in turns)
                matched_at = next((row["monotonic"] for row in rows
                    if row["stream"] == "avatar-event" and row["data"].get("type") == "user_transcription"
                    and fixture_time <= row["monotonic"] <= fixture_time + 8
                    and re.fullmatch(r"(?:what\s+is\s+)?(?:2|two)\s*(?:\+|plus)\s*(?:2|two)[?.!]*",
                                  row["data"].get("transcription", ""), re.I)), None)
                answers = [row["data"].get("transcription", "") for row in rows
                           if matched_at is not None and row["stream"] == "avatar-event"
                           and row["data"].get("type") == "agent_transcription"
                           and matched_at < row["monotonic"] <= fixture_time + 12]
                answered = any(re.search(r"\b(?:four|4)\b", text, re.I) for text in answers)
                answer_at = next((row["monotonic"] for row in rows
                    if matched_at is not None and row["stream"] == "avatar-event"
                    and row["data"].get("type") == "agent_transcription"
                    and matched_at < row["monotonic"] <= fixture_time + 12
                    and re.search(r"\b(?:four|4)\b", row["data"].get("transcription", ""), re.I)), None)
                metadata["recognition_latency_ms"] = round((matched_at - fixture_time) * 1000) if matched_at else None
                metadata["answer_text_latency_ms"] = round((answer_at - fixture_time) * 1000) if answer_at else None
                metadata["interruption_transcripts"] = turns
                metadata["interruption_answers"] = answers
                # The PCM frames tell us whether the fixture actually overlapped
                # a spoken reply rather than silence after a false interruption.
                import wave
                import numpy as np
                with wave.open(str(recording).replace("-events.jsonl", "-source-pcm.wav")) as wav:
                    pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(float)
                for row in rows:
                    if row["stream"] == "source-pcm" and fixture_time <= row["monotonic"] <= fixture_time + .3:
                        samples = pcm[row["offset"] // 2:(row["offset"] + row["bytes"]) // 2]
                        source_active |= bool(len(samples) and np.sqrt(np.mean(samples ** 2)) > 100)
                with wave.open(str(recording).replace("-events.jsonl", "-sent-pcm.wav")) as wav:
                    sent = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(float)
                for row in rows:
                    if row["stream"] == "sent-pcm" and fixture_time <= row["monotonic"] <= fixture_time + .3:
                        samples = sent[row["offset"] // 2:(row["offset"] + row["bytes"]) // 2]
                        rendered_active |= bool(len(samples) and np.sqrt(np.mean(samples ** 2)) > 128)
                # Signal energy is diagnostic, not a substitute for recognition.
                # Both windows include any residual echo; neither is pure voice.
                with wave.open(str(recording).replace("-events.jsonl", "-forwarded-microphone-pcm.wav")) as wav:
                    uplink = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(float)
                for name, begin, end in (("before_fixture", fixture_time - 1, fixture_time),
                                         ("during_fixture", fixture_time, fixture_time + 1.175)):
                    chunks = [uplink[row["offset"] // 2:(row["offset"] + row["bytes"]) // 2]
                              for row in rows if row["stream"] == "forwarded-microphone-pcm"
                              and begin <= row["monotonic"] < end]
                    samples = np.concatenate(chunks) if chunks else np.array([])
                    metadata["uplink_rms_" + name] = round(float(np.sqrt(np.mean(samples ** 2))), 1) if len(samples) else None
                metadata["bridge_recording"] = str(recording).replace("-events.jsonl", "")
                metadata["first_sustained_quiet_ms"] = {}
                for stream, values in (("source-pcm", pcm), ("sent-pcm", sent)):
                    quiet_start = None
                    quiet_end = None
                    for row in rows:
                        if row["stream"] != stream or not fixture_time <= row["monotonic"] < fixture_time + 5:
                            continue
                        samples = values[row["offset"] // 2:(row["offset"] + row["bytes"]) // 2]
                        quiet = len(samples) and np.sqrt(np.mean(samples ** 2)) <= 128
                        if quiet:
                            # A delivery stall must not masquerade as quiet audio.
                            if quiet_start is None or row["monotonic"] - quiet_end > .06:
                                quiet_start = row["monotonic"]
                            quiet_end = row["monotonic"] + len(samples) / 16000
                            if quiet_end - quiet_start >= .35:
                                metadata["first_sustained_quiet_ms"][stream] = round((quiet_start - fixture_time) * 1000)
                                break
                        else:
                            quiet_start = quiet_end = None
                    else:
                        metadata["first_sustained_quiet_ms"][stream] = None
                # A quiet interval can be a natural pause. Confirm the provider's
                # old reply was interrupted separately before calling it a stop.
                print("Interruption transcripts:", turns, flush=True)
                print("Interruption answers:", answers, flush=True)
                break
        metadata["correct_interruption_transcript"] = recognized
        metadata["correct_interruption_reply"] = answered
        metadata["source_speaking_at_fixture"] = source_active
        metadata["rendered_speaking_at_fixture"] = rendered_active
        adc_peaks = [int(value) for value in re.findall(r"\braw_peak=(\d+)", log)]
        metadata["microphone_adc_peak"] = max(adc_peaks, default=None)
        metadata["microphone_adc_clips"] = sum(int(value) for value in re.findall(r"\bclipped=(\d+)", log))
        metadata["microphone_output_clips"] = sum(int(value) for value in re.findall(r"\boutput_clipped=(\d+)", log))
        Path(prefix + "-clock.json").write_text(json.dumps(metadata, indent=2) + "\n")
        print("Exact two-plus-two recognition check:", recognized, "overlapping source speech:", source_active,
              "speaker PCM active:", rendered_active, flush=True)
    print("Captured physical speaker and board logs:", prefix, flush=True)
    print("Board fixture exit:", metadata.get("fixture_exit"), flush=True)
    if metadata.get("fixture_exit") or metadata.get("correct_interruption_transcript") is False or metadata.get("correct_interruption_reply") is False or metadata.get("source_speaking_at_fixture") is False or metadata.get("rendered_speaking_at_fixture") is False:
        sys.exit(1)


if __name__ == "__main__":
    main()
