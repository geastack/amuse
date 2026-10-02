"""Compare the same synthesis before and after avatar delivery, without uploading."""
import argparse
import json
from pathlib import Path

import numpy as np

from analyze_board_audio import alignment, pcm


def compare(received: np.ndarray, provider: np.ndarray) -> dict:
    windows = []
    changes = []
    previous = None
    # Local matching tolerates startup padding. A change in offset between
    # matching speech segments identifies inserted/removed time; an ordinary
    # prosodic pause in both recordings leaves the offset unchanged.
    for start in range(0, min(len(received), 16000 * 12) - 3200 + 1, 3200):
        reference = received[start:start + 3200]
        if np.sqrt(np.mean(reference ** 2)) < 100:
            continue
        offset, strength = alignment(reference, provider)
        if abs(strength) < .8:
            continue
        entry = {"received_ms": start / 16, "provider_ms": offset / 16,
                 "lag_ms": (start - offset) / 16,
                 "correlation": round(strength, 4)}
        windows.append(entry)
        if previous:
            change = entry["lag_ms"] - previous["lag_ms"]
            if abs(change) >= 80:
                changes.append({"after_received_ms": previous["received_ms"],
                                "before_received_ms": entry["received_ms"],
                                "inserted_ms": change})
        previous = entry
    return {"matching_windows": windows, "timeline_changes": changes,
            "same_synthesis_confirmed": len(windows) >= 3}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("received", help="Daily source PCM WAV")
    parser.add_argument("provider", help="Matching ElevenLabs conversation WAV, not a new synthesis")
    args = parser.parse_args()
    report = compare(pcm(args.received), pcm(args.provider))
    output = args.received + "-provider-comparison.json"
    Path(output).write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))
    print("Saved comparison:", output)


if __name__ == "__main__":
    main()
