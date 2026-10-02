# End-to-end audio capture

Install `audio-diagnostic-requirements.txt` in the existing media Python environment.
The production bridge needs only `video-bridge-requirements.txt`.

Start the bridge with `--record-prefix .gea/audio-drop`. Each conversation writes
timestamped incoming avatar PCM, board microphone PCM after native AEC and gain, the microphone
PCM actually forwarded to Daily, outgoing PCM, incoming RGB video, and avatar
events. A disk worker owns every write. Audio and events are captured until Stop
so overlapping device sessions can be compared even when they start apart.
Large raw video capture is bounded to the first 45 seconds after bridge join;
the actual conversation keeps running normally.
No credentials or room tokens are recorded.

Each device has a separate recording prefix. The clock entry and per-chunk
monotonic timestamps align recordings across devices; WAV sample positions alone
do not account for different connection times or capture gaps. Stop closes only
that device's recording and session.

Run `python tools/capture_board_audio.py --board amoled` to capture the physical
speaker through the Studio Display microphone while the Gea USB fixture performs
15 seconds of actual playback. `--browse-next` selects the next character first.
`--microphone "Device Name"` selects another CoreAudio microphone. The microphone
WAV remains at its native 48 kHz; per-block ADC timestamps and overflow status are
saved beside it.

Run `python tools/analyze_board_audio.py <bridge-prefix> <acoustic-prefix>` for
byte-exact receive/send comparison, waveform alignment, source quiet intervals,
physical speaker levels and packet timings. `python tools/render_media_recording.py <bridge-prefix>`
renders the received audio/video to a watchable MP4, preserving capture timing.

`--diagnostic-silent-mic` on the bridge is an isolated cancellation test: it records
actual microphone input while forwarding clocked silence. Do not leave that flag
on the live conversation server. Normal operation publishes silence through the
entire opening line. After speech has started, one second of continuously delivered
quiet PCM enables the microphone. Pre-greeting silence and transport stalls cannot
enable it. This covers the device reservoir and DMA tail; later replies keep full
duplex, with no repeated microphone gate.

The native app also defers `getUserMedia` and microphone `pipeTo` until the bridge
sends `microphone-ready` after that opening. The ES7210 ADC, capture task and AEC
are therefore unopened during the greeting, rather than merely having their
samples discarded on the laptop. WebSocket ping/pong keeps the connection alive
without a microphone uplink. The following conversation uses full duplex.

Normal startup now joins with the learner microphone track unpublished, receives
idle avatar video for one second, then publishes the generated silent track.
This starts the hosted greeting after the avatar's media pipeline has warmed.
It changes when the producer begins, not audio/video buffer sizes or playback
speed. `--diagnostic-publish-immediately` reproduces the previous cold-start path
for comparison. The physical microphone remains off until the greeting ends.

`--diagnostic-hold-opening-video` delivers one still to establish the shared
playback clock, then skips JPEG encoding and frame delivery through the greeting.
Empty multipart lines keep the native HTTP reader alive without invoking its
decoder. Video resumes when the opening gate completes. This is an isolation
test, not a production fix; normal bridge startup leaves it off.

`python tools/compare_provider_audio.py <received-wav> <provider-wav>` compares
matching speech windows from the same conversation. It reports changes in their
timeline offset, which distinguish time inserted during streaming/delivery from
a prosodic pause present in both recordings. Use the matching ElevenLabs
conversation recording, never a new TTS synthesis of the same text. A provider
recording can assemble chunks without their live arrival timing, so this locates
the problem between stored synthesis and received playback, not an individual
server inside that path.
