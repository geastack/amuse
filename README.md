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

## Setup

Requires Node.js 20.19+, 22.13+, or 24+ and Python 3.11+. All Geastack dependencies
install from released npm packages; no sibling repositories are required.

```sh
npm ci
cp .env.example .env
```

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
python tools/video_bridge.py --host <computer-LAN-IP> --video-format jpeg
```

Leave the bridge running while using the app. Multiple boards can connect to
the same bridge, each with its own conversation.

## Build and flash

Register the board with `npx gea setup`, using `amoled-18` for the Waveshare
AMOLED 1.8 or `amoled` for the AMOLED 2.06.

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
   Add `RILEY_LEMONSLICE_AGENT_ID` to `src/env.d.ts`, put its placeholder in
   `.env.example`, and set its real value only in your local `.env`.

4. Import the definition in `src/characters/index.ts` and add it to the
   `characters` array. The array determines the swipe order:

   ```ts
   import riley from './riley/index.ts'

   export const characters: readonly Character[] = [zuck, alfred, felipe, jojo, todd, riley]
   ```

5. Prepare the display portraits and check the app:

   ```sh
   npm run prepare:portraits
   npm run check
   npm test
   ```

   This generates portraits for both supported displays. Rebuild and flash your
   board using the commands above, then swipe to the new persona and start a call.

## License

Copyright 2026 Geastack contributors. Licensed under the
[GNU General Public License version 3](LICENSE) (`GPL-3.0-only`).

Redistributed firmware must comply with GPLv3, including providing the corresponding
source and required notices. Dependencies retain their own licenses.
