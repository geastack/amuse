# Gea Amuse

Real-time video calls with AI agent personas on ESP32-S3 touch displays, built
with Gea, LemonSlice, and ElevenLabs. Meet Zuck, Alfred, Felipe, Jojo, and Todd.

![Gea Amuse](docs/images/amuse.gif)

Swipe to choose a character, then tap **Start** to talk.

## Meet the personas

Each persona has its own voice and personality, with a live animated avatar
during the call.

| Persona | Personality                                                               |
| ------- | ------------------------------------------------------------------------- |
| Zuck    | An earnest, awkward tech nerd with dry humor; a fictional cartoon parody. |
| Alfred  | A thoughtful scholar in glasses and a bow tie.                            |
| Felipe  | An imaginative artist in a black beret.                                   |
| Jojo    | A lively optimist with a pink heart and sunglasses.                       |
| Todd    | An easygoing frog with a black bow tie.                                   |

The plush personas use LemonSlice CWM-1 avatars and ElevenLabs Flash v2 voices.

## Agent access

You must create your own LemonSlice and ElevenLabs agents. This repository
contains portraits, character definitions, and configuration templates, not
access to the author's hosted agents. Real agent IDs belong in the ignored
local `.env` file; `.env.example` contains placeholders. The `${VARIABLE_NAME}`
values in character `config.json` files also refer to that local configuration.

The app uses LemonSlice's hosted pipeline. Its current ElevenLabs import needs
the ElevenLabs agent to allow unauthenticated connections. Keeping IDs out of
the repository avoids publishing them; it does not add provider access control.

## Hardware

Supports Waveshare ESP32-S3 Touch AMOLED 1.8 (368 × 448) and AMOLED 2.06
(410 × 502), using their microphones, speaker, and touchscreen. You need a USB
data cable for flashing and a 2.4 GHz Wi-Fi network for calls.

### Microphone processing

The AMOLED 2.06 build opts into both physical microphones with
`GEA_AUDIO_AEC_MICROPHONES=2`. The native driver captures MIC1, the speaker
loopback on MIC3, and MIC2 together, averages the two microphones without adding
gain, and runs one full-duplex echo canceller against the speaker reference.
This retains the processing cost of one AEC channel; two separate AEC channels
are not used.

The 2.06 override uses four DMA descriptors and an AEC output-gain scale of
`0.25f`, approximately 13.34 total gain. Its Espressif digital AGC follows AEC,
with 12 dB compression gain, a limiter, and a -6 dBFS target. Peak protection
before PCM16 conversion and after AGC keeps output within 28000 peak.

The AMOLED 1.8 has one physical microphone. It runs the native Espressif
`AEC_MODE_FD_HIGH_PERF` canceller with normal residual echo suppression, using
synchronized ES8311 microphone and DAC-reference samples. Hardware capture starts
when audio connects, so AEC trains during the greeting. The bridge publishes
silence until the greeting finishes; subsequent turns remain full duplex.
The 2.06 keeps its deferred hardware-capture startup.

Both boards start with speaker volume at 100%. The 1.8 analog microphone gain
override is 18 dB, with a `1.0f` AEC makeup-gain scale (approximately 53.09 total gain).
Lower analog gain protects the ADC from its own speaker; protected digital gain
and AGC restore the cancelled signal without PCM overflow. These are calibration
settings, not a guarantee of acoustic interruption quality. See the recorded
trials below before changing them.

For the 1.8, the bridge suppresses post-AEC background noise with WebRTC NS.
Its noise estimate trains during the protected greeting before publication.
Normal native AEC keeps its linear filter running and releases NLP suppression
only after 128 ms of quiet reference. The firmware does not attenuate playback
when it detects speech.

At 100% speaker volume, three fixed acoustic interruption trials stopped the
original reply but misheard the question in every case. The same recorded
question was recognized correctly during silence. Full-volume interruption
reliability remains unresolved; see the [measured baseline](tools/AUDIO_DIAGNOSTICS.md#100-speaker-interruption-baseline-2026-10-03).

Run the bridge with `--microphone-gain-db 0` and leave the diagnostic
`--server-aec` and `--microphone-auto-gain` flags off for native AEC/AGC firmware.
Comparing signal energy alone cannot establish whether another AEC removed
human speech or correctly suppressed speaker echo; validate the exact recorded
phrase and audible stopping during overlap.

For barge-in, the ElevenLabs agent must include `interruption` in
`conversation_config.conversation.client_events`. All five local character
settings include it. Apply the setting to your own agent with
`python3 tools/protect_agent_openings.py <character> --allow-interruptions`.
The script verifies opening protection and interruption events while preserving
voice and privacy settings, and records the result in that character's
`config.json`. It reads the agent ID from `<CHARACTER>_ELEVENLABS_AGENT_ID` in
`.env` (or the environment). It reads the ElevenLabs API key from the exported
`ELEVENLABS_API_KEY` variable, or from an `ELEVENLABS_API_KEY=<key>` line in
`~/.zshrc`. The key is not read from `.env`, because `.env` is compiled into
the firmware. See the
[ElevenLabs conversation-flow documentation](https://elevenlabs.io/docs/eleven-agents/customization/conversation-flow#interruptions).

The native microphone processing (adaptive gain and input gain in
`targets/esp32/chip_bindings/audio/echo_cancellation.*` and `es8311.cpp`, set
through `GEA_AUDIO_AEC_AUTO_GAIN` and `GEA_AUDIO_AEC_INPUT_GAIN_DB`) ships in
`@geastack/targets` 0.1.101 and later. The versions pinned in `package.json`
(targets 0.1.92) predate it, so Setup installs a newer set. No paired
capture protocol or host patch is required. The native adapter regression covers
channel ordering, frame boundaries, gain headroom, allocation failure and restart.
The bridge-call tests cover greeting startup and cleanup during microphone opening.
See [audio diagnostics](tools/AUDIO_DIAGNOSTICS.md) for live test evidence.

## Setup

Requires Node.js 22.13+ or 24+, Python 3.11+, CMake and Ninja. All Geastack
dependencies install from released npm packages; no sibling repositories are
required.

```sh
npm ci
cp .env.example .env
```

The second command updates `package.json` and `package-lock.json`.

Create an ElevenLabs agent for each persona, configure its personality, voice,
and greeting, then import it into your own LemonSlice account. Upload that
persona's `src/characters/<name>/images/source.jpg` as the avatar reference;
use CWM-1 and a 1:1 aspect ratio. The character definitions describe their voices
and personalities, and the JSON templates preserve any additional settings.
For the current hosted import, leave ElevenLabs' **Require authentication** off.

Fill in your LemonSlice API key, Wi-Fi credentials, and your own agent IDs in
`.env`. Set both IDs for Alfred, Felipe, Jojo, Todd, and Zuck using the variables
in `.env.example`. A LemonSlice avatar ID and an ElevenLabs voice agent ID are
different identifiers. For example:

```dotenv
LEMONSLICE_API_KEY=<your-LemonSlice-API-key>
ALFRED_LEMONSLICE_AGENT_ID=<your-Alfred-LemonSlice-agent-ID>
ALFRED_ELEVENLABS_AGENT_ID=<your-Alfred-ElevenLabs-agent-ID>
GEA_WIFI_SSID=<your-Wi-Fi-name>
GEA_WIFI_PASSWORD=<your-Wi-Fi-password>
```

Credentials are embedded in the firmware: the LemonSlice API key
(`src/services/RoomApi.ts`), the Wi-Fi password, the agent IDs and the bridge
token are compiled in. Keep `.env` and built firmware private.

The required bridge is a Python server running on your computer. It connects to
LemonSlice and relays audio and video to the board. Keep both on the same network.
`VIDEO_BRIDGE_URL` is that server's address: your computer's local network IP,
with port `8780`. For example, if the computer's IP is `192.168.1.50`:

```dotenv
VIDEO_BRIDGE_URL=http://192.168.1.50:8780
VIDEO_BRIDGE_TOKEN=<your-generated-token>
```

Find the computer's IP in its network settings. Use that address, without a
trailing slash; `localhost` would point to the board itself.

Generate a token with `openssl rand -hex 32` and paste it into `.env`. The app and
bridge both read `VIDEO_BRIDGE_TOKEN` from that file to authenticate connections.

Start the bridge, replacing `<computer-LAN-IP>` with the same IP:

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r tools/video-bridge-requirements.txt
python tools/video_bridge.py --host <computer-LAN-IP> --video-format jpeg --microphone-gain-db 0
```

Leave the bridge running while using the app. Multiple boards can connect to
the same bridge, each with its own conversation.

## Build and flash

Both boards build with ESP-IDF 6.0.2. `gea setup` installs that release and
registers the board:

```sh
npx gea setup
```

Leave `IDF_PATH` unset in the terminal you build from. In the wizard, choose **Known supported board**,
select the Waveshare ESP32-S3 Touch AMOLED 1.8 or 2.06 and its USB connection,
and keep the suggested alias: `amoled-18` for the 1.8 or `amoled` for the 2.06,
the names the scripts below use.

```sh
# AMOLED 1.8
npm run build:amoled-18
npm run flash:amoled-18

# AMOLED 2.06
npm run build:amoled-206
npm run flash:amoled-206
```

## Development

```sh
npm run check
npm test
npm run test:bridge
```

Activate the Python environment before running bridge tests.

## Add a persona

1. Create an agent in LemonSlice and configure its avatar, personality, greeting,
   and voice. To match the existing plush personas, use CWM-1, a 1:1 image, and an
   ElevenLabs Flash v2 voice. Copy the **LemonSlice agent ID** from its settings
   URL; this is different from an ElevenLabs agent ID.
2. Choose a lowercase ID, such as `riley`, and save the portrait as
   `src/characters/riley/images/source.jpg`. Use the same image and framing as
   the hosted avatar so the portrait matches the start of the call.
3. Create `src/characters/riley/index.ts`:

   ```ts
   import portrait from './images/source.jpg'
   import type { Character } from '../types.ts'

   const riley: Character = {
     id: 'riley',
     name: 'Riley',
     agentId: process.env.RILEY_LEMONSLICE_AGENT_ID ?? '',
     portrait,
     description: 'Riley, a curious explorer',
     background: '#000000',
     portraitFit: 'contain',
     portraitPosition: 'center',
     videoFit: 'contain',
   }

   export default riley
   ```

   The ID must match the character folder name. Personality and voice are
   configured in the hosted agent; this definition connects it to the app.
   Alfred, Felipe, Jojo and Todd also carry an optional `speech` block naming
   their ElevenLabs agent (`process.env.<ID>_ELEVENLABS_AGENT_ID`), model and
   voice; copy one of theirs to describe the voice in the app.

4. Create `src/characters/riley/config.json`, following an existing persona's.
   It records the hosted agent's settings (name, personality, welcome message,
   avatar prompts, voice) and holds the agent IDs as placeholders:
   `"agent_id": "${RILEY_LEMONSLICE_AGENT_ID}"` and
   `"elevenlabs_agent_id": "${RILEY_ELEVENLABS_AGENT_ID}"`.
   `tools/protect_agent_openings.py riley` reads and updates this file.
5. Declare both IDs, `RILEY_LEMONSLICE_AGENT_ID` and
   `RILEY_ELEVENLABS_AGENT_ID`, in `process.env` in `src/env.d.ts`, next to the
   existing personas'. Add both placeholders to `.env.example` (the build
   injects only keys declared there) and set their real values only in your
   local `.env`.

6. Import the definition in `src/characters/index.ts` and add it to the
   `characters` array. The array determines the swipe order:

   ```ts
   import riley from './riley/index.ts'

   export const characters: readonly Character[] = [zuck, alfred, felipe, jojo, todd, riley]
   ```

7. Prepare the display portraits and check the app:

   ```sh
   npm run prepare:portraits
   npm run check
   npm test
   ```

   This generates `images/368x448/portrait.jpg` and
   `images/410x502/portrait.jpg` for both supported displays. Rebuild and flash your
   board using the commands above, then swipe to the new persona and start a call.

## License

Copyright 2026 Geastack contributors. Licensed under the
[GNU General Public License version 3](LICENSE) (`GPL-3.0-only`).

Redistributed firmware must comply with GPLv3, including providing the corresponding
source and required notices. Dependencies retain their own licenses.

For live tuning and board-to-board acoustic conversation experiments, see the
[Flora / Zuck Audio Lab](tools/AUDIO_LAB.md).
