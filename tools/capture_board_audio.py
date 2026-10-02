"""Record the physical board speaker alongside a bounded Gea media check."""
from __future__ import annotations

import argparse
import json
import subprocess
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
    args = parser.parse_args()
    prefix = args.prefix + "-" + time.strftime("%Y%m%dT%H%M%S")
    metadata = {"wall_time": time.time(), "monotonic": time.monotonic(),
                "microphone": args.microphone, "board": args.board}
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
            ], stdout=board_log, stderr=subprocess.STDOUT, timeout=75)
            metadata["fixture_exit"] = result.returncode
    finally:
        recorder.close()
        metadata["capture_end_monotonic"] = time.monotonic()
        metadata["microphone_statuses"] = recorder.statuses
        Path(prefix + "-clock.json").write_text(json.dumps(metadata, indent=2) + "\n")
    print("Captured physical speaker and board logs:", prefix, flush=True)
    print("Board fixture exit:", metadata.get("fixture_exit"), flush=True)


if __name__ == "__main__":
    main()
