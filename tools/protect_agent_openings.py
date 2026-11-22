"""Protect a character's opening and optionally enable normal turn interruptions."""
import argparse
import copy
import json
import os
from pathlib import Path
import re
import shlex
import urllib.request


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("character", help="Character folder under src/characters")
    parser.add_argument("--allow-interruptions", action="store_true",
                        help="Enable interruption events for subsequent spoken replies")
    parser.add_argument("--turn-eagerness", choices=("patient", "normal", "eager"),
                        help="Set normal-turn response eagerness without changing the opening")
    args = parser.parse_args()
    name = args.character
    if not re.fullmatch(r"[a-z0-9-]+", name):
        parser.error("Invalid character folder name")

    root = Path(__file__).parents[1]
    config_path = root.joinpath("src/characters", name, "config.json")
    settings = json.loads(config_path.read_text())
    identity = settings["elevenlabs_agent_id"]
    placeholder = re.fullmatch(r"\$\{([A-Z0-9_]+)\}", identity)
    if placeholder:
        environment = dict(os.environ)
        env_path = root / ".env"
        if env_path.exists():
            for line in env_path.read_text().splitlines():
                match = re.match(r"\s*([A-Z0-9_]+)=(.*)", line)
                if match:
                    words = shlex.split(match[2])
                    environment.setdefault(match[1], words[0] if words else "")
        identity = environment.get(placeholder[1], "")
    if not re.fullmatch(r"agent_[a-zA-Z0-9]+", identity):
        raise RuntimeError("Set " + name.upper() + "_ELEVENLABS_AGENT_ID in .env")

    # The API key administers the agent, so it is never read from .env: that
    # file is compiled into the firmware. An exported variable wins, then a
    # line in ~/.zshrc.
    key = os.environ.get("ELEVENLABS_API_KEY")
    profile = Path.home().joinpath(".zshrc")
    if not key and profile.exists():
        for line in profile.read_text().splitlines():
            match = re.match(r"\s*(?:export\s+)?ELEVENLABS_API_KEY=(.*)", line)
            if match:
                key = shlex.split(match[1])[0]
    if not key:
        raise RuntimeError("Export ELEVENLABS_API_KEY, or set it in ~/.zshrc")

    def api(identity, body=None):
        request = urllib.request.Request("https://api.elevenlabs.io/v1/convai/agents/" + identity,
            data=json.dumps(body).encode() if body is not None else None,
            method="PATCH" if body is not None else "GET",
            headers={"xi-api-key": key, "Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.load(response)

    before = api(identity)
    expected = copy.deepcopy(before["conversation_config"])
    expected["agent"]["disable_first_message_interruptions"] = True
    update = {"agent": {"disable_first_message_interruptions": True}}
    if args.allow_interruptions:
        events = expected["conversation"]["client_events"]
        if "interruption" not in events:
            events.append("interruption")
        update["conversation"] = {"client_events": events}
    if args.turn_eagerness:
        expected["turn"]["turn_eagerness"] = args.turn_eagerness
        update["turn"] = {"turn_eagerness": args.turn_eagerness}
    if before["conversation_config"] != expected:
        api(identity, {"conversation_config": update})
    after = api(identity)
    if after["conversation_config"] != expected:
        raise RuntimeError(name + ": unexpected speech configuration change")
    if after["platform_settings"] != before["platform_settings"]:
        raise RuntimeError(name + ": unexpected platform/privacy change")
    settings["elevenlabs_disable_first_message_interruptions"] = True
    if args.allow_interruptions:
        settings["elevenlabs_interruptions_enabled"] = True
    if args.turn_eagerness:
        settings["elevenlabs_turn_eagerness"] = args.turn_eagerness
    config_path.write_text(json.dumps(settings, indent=2) + "\n")
    result = "normal interruptions enabled" if args.allow_interruptions else "normal turn settings unchanged"
    if args.turn_eagerness:
        result = "turn eagerness=" + args.turn_eagerness
    print(name + ": opening protected; " + result + "; voice and privacy unchanged", flush=True)


if __name__ == "__main__":
    main()
