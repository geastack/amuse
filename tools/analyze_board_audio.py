"""Align the same utterance at Daily receive, bridge send and physical speaker."""
from __future__ import annotations

import argparse
import json
import wave
from pathlib import Path

import numpy as np


def pcm(path: str) -> np.ndarray:
    with wave.open(path) as recording:
        rate = recording.getframerate()
        values = np.frombuffer(recording.readframes(recording.getnframes()), dtype="<i2").astype(float)
        if rate == 48000:
            # Offline low-pass before decimation; no alteration to captured WAV.
            taps = np.arange(-48, 49)
            kernel = np.sinc(taps / 3) * np.hamming(len(taps))
            values = np.convolve(values, kernel / sum(kernel), mode="same")[::3]
        elif rate != 16000:
            raise ValueError("Expected 16 kHz or 48 kHz mono PCM")
        return values


def rms(values: np.ndarray) -> np.ndarray:
    return np.sqrt(np.mean(values[:len(values) // 320 * 320].reshape(-1, 320) ** 2, axis=1))


def alignment(reference: np.ndarray, physical: np.ndarray) -> tuple[int, float]:
    length = 1 << (len(reference) + len(physical) - 1).bit_length()
    correlation = np.fft.irfft(np.fft.rfft(physical, length) *
                              np.conj(np.fft.rfft(reference, length)), length)
    correlation = correlation[:len(physical) - len(reference) + 1]
    energy = np.concatenate(([0], np.cumsum(physical ** 2)))
    denominator = np.sqrt(np.sum(reference ** 2) *
                          np.maximum(1, energy[len(reference):] - energy[:-len(reference)]))
    normalized = correlation / denominator
    offset = int(np.argmax(np.abs(normalized)))
    return offset, float(normalized[offset])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="Bridge recording prefix")
    parser.add_argument("acoustic", help="Mac microphone recording prefix")
    args = parser.parse_args()
    source = pcm(args.source + "-source-pcm.wav")
    sent = pcm(args.source + "-sent-pcm.wav")
    physical = pcm(args.acoustic + ".wav")
    anchor = int(np.flatnonzero(np.abs(sent) > 100)[0])
    source_bytes = source.astype("<i2").tobytes()
    sent_bytes = sent.astype("<i2").tobytes()
    byte_offset = source_bytes.find(sent_bytes[anchor * 2:anchor * 2 + 4096]) - anchor * 2
    exact = byte_offset >= 0 and source_bytes[byte_offset:byte_offset + len(sent_bytes)] == sent_bytes
    speech = int(np.flatnonzero(rms(sent) > 100)[0]) * 320
    offset, correlation = alignment(sent[speech:speech + 64000], physical)
    aligned = physical[offset:offset + min(len(sent) - speech, len(physical) - offset)]
    original = sent[speech:speech + len(aligned)]
    source_levels, physical_levels = rms(original), rms(aligned)
    entries = [json.loads(line) for line in Path(args.source + "-events.jsonl").read_text().splitlines()]
    microphone = [json.loads(line) for line in Path(args.acoustic + "-microphone.jsonl").read_text().splitlines()]
    gaps = {}
    for stream in ("source-pcm", "sent-pcm", "microphone-pcm"):
        packets = [entry for entry in entries if entry["stream"] == stream]
        gaps[stream] = {"packets": len(packets), "maximum_interval_ms": float(np.max(
            np.diff([packet["monotonic"] for packet in packets]), initial=0) * 1000)}
    quiet = []
    begin = None
    for index, level in enumerate(list(source_levels[:200]) + [1000]):
        if level < 30 and begin is None:
            begin = index
        elif level >= 30 and begin is not None:
            if index - begin >= 3:
                quiet.append({"start_ms": begin * 20, "end_ms": index * 20,
                              "source_rms": source_levels[begin:index].round(1).tolist(),
                              "physical_rms": physical_levels[begin:index].round(1).tolist()})
            begin = None
    windows = []
    for index in range(0, min(len(original), 160000) - 3200, 3200):
        reference = original[index:index + 3200]
        if np.sqrt(np.mean(reference ** 2)) < 100:
            continue
        center = offset + index
        lower = max(0, center - 1600)
        upper = min(len(physical), center + 3200 + 1600)
        local_offset, strength = alignment(reference, physical[lower:upper])
        windows.append({"start_ms": index / 16,
                        "offset_error_ms": (lower + local_offset - center) / 16,
                        "correlation": round(strength, 3)})
    report = {"exact_source_to_send": exact, "source_trim_ms": byte_offset / 32,
              "physical_first_speech_ms": offset / 16, "waveform_correlation": correlation,
              "microphone_overflows": [entry for entry in microphone if entry["status"]],
              "packet_timing": gaps, "quiet_intervals_first_four_seconds": quiet,
              "physical_alignment_windows": windows,
              "levels_20ms": {"source": source_levels.round(1).tolist(),
                               "physical": physical_levels.round(1).tolist()}}
    output = args.acoustic + "-analysis.json"
    Path(output).write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({key: value for key, value in report.items() if key != "levels_20ms"}, indent=2))
    print("Full comparison:", output)


if __name__ == "__main__":
    main()
