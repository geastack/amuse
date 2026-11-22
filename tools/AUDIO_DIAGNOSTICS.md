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

The AMOLED 2.06 defers `getUserMedia` and microphone `pipeTo` until the bridge
sends `microphone-ready` after that opening. The AMOLED 1.8 starts capture when
audio connects to train AEC against its speaker throughout the opening, while
the bridge still publishes silence. Its `CustomAudioSource` disables automatic
silence because capture supplies clocked silence itself. WebSocket ping/pong
keeps either connection alive; subsequent conversation is full duplex.

Normal startup joins with the learner microphone track unpublished, receives
idle avatar video for one second, then publishes the generated silent track.
This starts the hosted greeting after the avatar's media pipeline has warmed.
`--diagnostic-publish-immediately` reproduces the previous cold-start path.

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

## Firmware AEC and adaptive gain

With `GEA_AUDIO_AEC_AUTO_GAIN=1`, cancellation and protected adaptive gain run
on the board. Use `--microphone-gain-db 0` on the bridge and leave
`--server-aec` and `--microphone-auto-gain` off. They remain explicit diagnostic
options for comparing pipelines, rather than additional processing to apply
after this firmware by default. In the 1.8 interruption trial on 2026-10-03,
server AEC reduced a 6591-RMS board microphone block to 62 RMS (approximately
40 dB attenuation). Recognition alone does not prove prompt stopping: compare
source/sent PCM timing, the native speaker queue, and user confirmation.

Zuck and Felipe also lacked `interruption` in ElevenLabs client events.
`protect_agent_openings.py <character> --allow-interruptions` enables it while
verifying other speech and privacy settings are preserved. This applies to new
calls; the welcome message remains protected once at startup.

The AMOLED 1.8 build was flashed with protected adaptive gain. At 100% speaker
level the 0.7-volume acoustic interruption fixture produced no transcript, both
with and without the diagnostic second AEC; the louder 1.0-volume fixture did produce the
expected interruption. ElevenLabs marked the old assistant reply as interrupted
and retained only its spoken beginning before answering the new user turn.
At 50% speaker level, the 0.7-volume fixture passed the transcript/lifecycle
checks, but only "Yes" was transcribed from the longer phrase. This establishes
a partial recognition improvement, not complete recognition or instant audible
cessation between two boards. Processing stayed around 12 ms per 32 ms frame,
with zero output clips or AGC full-scale samples. The native speaker queue was
mostly tens of milliseconds in the full-volume trials, with a temporary
300–350 ms backlog in the final trial. All diagnostic rooms were terminated
and the board returned to idle. Real two-board interruption quality still
requires a physical listening check.

## Short interruption regression: two plus two

Use the existing media Python environment with bridge recording enabled:

```sh
python tools/capture_board_audio.py --board amoled-18 \
  --regular-reply-overlap --interruption-fixture two-plus-two.wav --fixture-volume 1
```

The tracked 16 kHz fixture says "What is two plus two?" (macOS Samantha,
1.175 seconds). `--overlap-delay-ms` changes the delay after the first measured
speaker activity; the default is 1500 ms. The capture wrapper requires a matching
exact user transcript within eight seconds, an answer of four within twelve
seconds, and source speech during the fixture's
first 300 ms. An unrelated transcript or interruption during silence now fails
this regression. This is a recognition/overlap check; verify actual cancellation
with the provider's interrupted turn and the physical speaker recording too.

For the quiet-speaker control:

```sh
python tools/capture_board_audio.py --board amoled-18 \
  --regular-reply --primer-fixture two-plus-two.wav --fixture-volume 1
```

On 2026-10-03, six interruption attempts failed to recognize the exact phrase:

| Firmware/test variation                                              | Result                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 50% speaker, fixture 0.7                                             | "I don't know"; source had already stopped, so this was not valid overlap |
| 50% speaker, fixture 1.0                                             | No interruption transcript                                                |
| 50% speaker, fixture 1.0, 300 ms delay                               | Own reply returned as user speech                                         |
| 50% speaker, AEC trained during the protected greeting               | Own reply returned as user speech                                         |
| 25% speaker, AEC trained during the protected greeting               | "Mm-hmm. Hmm."                                                            |
| Same 25% trial with laptop output temporarily raised from 45% to 75% | "What is the cost to it?"                                                 |

The quiet-speaker control transcribed "What is two plus two?" exactly and
answered four. The laptop output level was restored to 45%. Warming AEC reduced
the initial echo burst and reducing playback volume reduced echo leakage, but
neither fixed the short interruption. Both firmware experiments were removed;
the previous 50% playback level and deferred hardware microphone remain.
Output clipping and AGC full-scale counts remained zero in these trials. All
owned diagnostic rooms were terminated. These results point to speech quality
during echo cancellation/playback, rather than a disabled interruption setting.
They do not establish the physical level or distance of a human/second-board
utterance, so compare those conditions before accepting a gain or AEC change.

## Same-clock server AEC experiment (2026-10-03)

The ESP-SR `AEC_MODE_VOIP_LOW_COST` experiment was rejected: even with zero
speaker reference, the story fixture's raw microphone RMS of 24–27 became
approximately 1 RMS before makeup gain. Processing took 12.4–13 ms per 16 ms
frame. The default native mode remains `AEC_MODE_FD_HIGH_PERF` for ordinary
capture; the rejected VOIP selector was removed.

A rejected paired-capture experiment sent synchronized raw microphone and
DAC-reference PCM to one server-side WebRTC AEC3 and AGC2. Native AEC and gain
were bypassed. The trial protocol was `{"pcm-paired":"<base64>"}` with
interleaved PCM16 `[microphone, reference]`, 16 kHz per channel, 160 pairs per
10 ms packet. Native DSP measured 0.13–0.15 ms per 20 ms frame.

The first 20 ms stereo transport accumulated seconds of upload backlog; 10 ms
packets fitted one TCP segment. An independent publisher assembled 20 ms mono
Daily writes and used a 500 ms bound after a 200 ms bound proved too strict for
Wi-Fi jitter. Automatic source silence was disabled to avoid competing clocks.
This remained connected but failed the valid short-interruption test below.
Paired transport, its queue, AEC mode selectors and its host changes were removed
from production code. The default wire format is mono `pcm` again.

The driver requires an explicit `Opening finished; microphone publication
enabled` control signal and a transcribed primer before accepting a regular
reply. `bot_ready` may precede bridge attachment, so 1.8 warm capture begins at
audio connection. The one-time upstream opening gate remains active.

Do not interpret energy reduction alone as speech loss: the previously observed
6591-to-62 RMS block may have contained speaker echo. Phrase recognition,
source activity at the fixture, provider cancellation and the physical recording
must agree before accepting this change.

The first warm paired-capture phrase trial was invalid: the driver treated two
quiet reference intervals within the greeting as its end, asked its primer while
publication was still gated, then mistook the greeting transcription for a story
reply. Its fixture overlapped protected greeting audio, not a regular response.
The driver now requires the explicit greeting-complete control before counting
quiet intervals. Earlier warm-AEC trials that used reference silence alone need
that same timing audit; their failures do not by themselves prove near-speech
suppression. Deferred-capture trials and the rejected VOIP quiet-primer result
are separate observations.

The valid paired-AEC3 trial at `.gea/board-acoustic-20261003T185910` heard the
story primer exactly and remained connected with native capture pending at zero.
The short fixture genuinely overlapped the resulting regular reply, but no user
transcript arrived for it. During overlap, post-AEC signal was 153 RMS versus
118 RMS immediately before it, with peak 1251 and AGC gain 0 dB. A four-times
boosted recording of that interval sent to ElevenLabs Scribe v2 was classified
as an outro jingle, not the test words. There were no clipped PCM samples. This
rejects paired AEC3 at that calibration as the fix, despite its good echo reduction.

The native linear-only `AEC_MODE_SR_HIGH_PERF` trials were also rejected.
At 50% and 25% playback they returned incorrect user speech. With 36 dB analog
gain and 12% playback, one trial heard "One and two plus two" and answered five,
then transcribed its own speaker as another user turn. That trial also started
inside a source pause. Linear-only cancellation and the mode selector were
removed; production uses FD cancellation with normal NLP again.

A valid native FD trial at `.gea/board-acoustic-20261003T193008`, with 36 dB
analog gain, 12% playback and laptop output at 45%, heard "What is your question?"
instead of the fixture. At laptop output 75%, the next trial
`.gea/board-acoustic-20261003T193218` transcribed "What is two plus two?" exactly
and answered four. The provider marked the robot-chef story interrupted; source
PCM went silent approximately 0.8 seconds after fixture start, before the
1.175-second fixture ended. Laptop output was restored to 45%. This is proof
of interruption at that acoustic level, not a fix validated at louder board
playback. An extra "Acquire" user turn after the greeting also needs checking.
The speaker was too quiet for the user, so the next calibration restores 50%
playback, reduces analog gain to 18 dB for ADC headroom and restores level with
protected digital makeup gain. Its acoustic result is still pending.

At 50% playback and 18 dB analog gain, 4.0x makeup gain produced incorrect
interruption text ("I don't like you") despite zero ADC/output clips. Releasing
NLP after a single quiet frame also caused false user turns from speaker tails
and was removed. Speech detection could nevertheless distinguish the question's
onset from the first echo burst (greater than 0.9 speech confidence versus at
most 0.65). A first ducking trial triggered about 0.43 seconds into the fixture
but still returned "I'd like to"; it also ducked the next reply's own initial echo.

The next calibration keeps 50% playback and 18 dB analog gain, reduces makeup
scale to 1.0x (53.09), and uses a 400 ms reply-onset guard for ducking. Confident
post-NS speech above 1000 RMS for 30 ms ducks PCM to 0.003 gain, with a 10 ms
attack, 500 ms hold and 200 ms release. Even a full-scale source then remains
below 128 peak in the hardware DAC reference. Normal NLP stays updated but its
output is bypassed after 128 ms of reference below 128 RMS; linear cancellation
continues. This avoids releasing suppression in a short word gap. The bridge
adds WebRTC NS level 2 after native AEC/AGC, training during the opening while
publication stays gated. Higher fixed makeup gain had boosted quiet background
noise to about 1000 RMS and one primer transcription took about 14 seconds to
finish; most actual speech was already peak-limited. The current combined
pipeline's live result is pending.

The combined 50% trial (`board-acoustic-20261003T200537`) transcribed the
question and answered four, but recording alignment showed playback ducking
started 311 ms before the fixture. This was a false pass: the question arrived
after the board had already become quiet. Repeated own-echo triggers also
made playback fluctuate. The ducker and its integration were removed.

Without ducking, the 50% trial (`board-acoustic-20261003T201356`) heard
“Mm-hmm.” and continued the story. The strict overlap check now also requires
actual sent speaker PCM above 128 RMS during the question's onset, alongside
the original source activity. Source activity alone cannot validate a test
that attenuates playback locally.

The user's speaker-volume feedback prompted a 75% calibration with ADC gain
remaining 18 dB. Full-volume interruption remains unproven. The physical
laptop fixture is much weaker at the board microphone than its own speaker;
a user-voice trial is needed to validate the actual conversational setup.
The second board has no mounted file storage, so uploading the same WAV for
playback there was unavailable and no files were written.

The 75% playback control (`board-acoustic-20261003T202212`) completed without
connection failures. The firmware confirmed speaker volume 75 (codec 95).
The microphone peak was 12987, about 8.04 dB below full scale, with zero ADC
clips. Only the injected quiet question appeared as a user turn; Zuck answered
four and produced no extra echo user turns. This verifies ordinary louder
playback and quiet listening, not barge-in. A real-voice interruption check at
75% remains pending.

## 100% speaker interruption baseline (2026-10-03)

The user requested full speaker volume. `Audio.setVolume(100)` is restored for
both boards, and Amuse was rebuilt and flashed on AMOLED 1.8. The bridge and
18 dB ADC / 53.09 makeup-gain / protected AGC / normal NLP configuration were
held constant for the following measurements. No local speaker ducking is used.
The Mac output was fixed at 75%, with `afplay` fixture gain 1.0, and restored
after the tests. Device positions were unchanged.

Each test first asked for a robot-chef story after the protected opening, then
played the 1.175-second “What is two plus two?” recording during that reply.
Both original source and actual outgoing speaker PCM were active at question
onset in all three tests. Each owned diagnostic room was terminated afterward.

| Delay from observed reply | Transcript during interruption  | Provider marked original story interrupted | Outgoing PCM sustained quiet after question onset | Correct question and four |
| ------------------------- | ------------------------------- | ------------------------------------------ | ------------------------------------------------- | ------------------------- |
| 300 ms                    | “That sounds good.”             | Yes                                        | 1934 ms                                           | No                        |
| 1500 ms                   | “Sure, please.”, then “Mm-hmm.” | Yes                                        | 1080 ms                                           | No                        |
| 3000 ms                   | “Hello.”                        | Yes                                        | 1019 ms                                           | No                        |

Recordings: `board-acoustic-20261003T204643`,
`board-acoustic-20261003T204736`, and `board-acoustic-20261003T204828`.
Provider records were matched to each owned call's start time. The interruption
flag was checked on the original story turn, excluding the final assistant
reply truncated by the test's Stop action. PCM timings use at least 350 ms
below 128 RMS with no delivery stall. Natural pauses alone are insufficient
proof; these timings are reported alongside the provider interruption flag.
They measure the bridge output rather than the exact final audible sample at
the physical speaker.

The result is 3/3 provider interruption events but **0/3 complete successful
interruptions**: none recognized the question or answered four. The first
1500-ms trial also produced an additional user turn after the fixture. This
small benchmark characterizes these fixed acoustic conditions, not a general
success probability for every speaker position or voice.

The full-volume quiet control (`board-acoustic-20261003T204953`) recognized
“What is two plus two?” exactly, answered four, and produced no extra user
turns. Across the three overlapping trials, microphone ADC peaks were 13818,
13402, and 14037 (at least 7.36 dB measured headroom), with zero ADC or output
clips. The quiet control also had zero ADC clips. This points to intelligibility
during overlap rather than hard PCM clipping; it does not yet identify whether
native residual suppression, residual echo, or downstream recognition is the
main cause.

The capture tool now saves fixture timing, exact recognition/answer latency,
uplink RMS before/during the question, ADC/output clip counts, and the first
sustained source/sent quiet interval in its clock JSON. Recognition guards and
quiet timing are separate from provider stop verification. Repeat this baseline
with the same speaker volume, fixture level and positions when changing AEC.

An offline Scribe v2 comparison of each question window (100 ms before fixture
onset through 1.6 seconds after onset) also failed to recover the exact question
from all three pre-NS microphone captures and all three forwarded captures.
The pre-NS 1500-ms case recovered only “I'm at two five two”; forwarded audio
was also incorrect. The board's post-AEC audio therefore already lacks reliable
question intelligibility under these test conditions. Removing bridge NS alone
is not established as a fix. Offline recognition is a diagnostic comparison,
not the hosted live recognizer or proof that a particular algorithm is solely
responsible. No processing settings were changed during this baseline.
