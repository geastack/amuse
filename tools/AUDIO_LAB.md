# Flora / Zuck acoustic lab

This opt-in app runs either Flora (Spark's OpenAI Realtime service) or Zuck
(Amuse's hosted LemonSlice service) on AMOLED 1.8 and AMOLED 2.06. The local
web page controls their sessions and DSP. Peer speech travels through the
boards' physical speakers and microphones. The browser has no microphone,
speaker playback, speech synthesis, or digital audio relay between agents.

## Development setup

Keep `spark` and `targets` beside this repository. The experiment imports
Spark's existing session implementation so fixes are shared. The controller uses
the pinned released CLI's USB serial implementation. Node 24 is supported. Run `npm ci` here.
Configure the existing ignored `.env` files with your own API credentials,
Zuck agent ID, Wi-Fi settings, `VIDEO_BRIDGE_URL=http://<computer LAN IP>:8780`,
and a random `VIDEO_BRIDGE_TOKEN` of at least 32 characters. Never commit them.
The app's ignored `apps/audio-lab/.env` should point to the root `.env`.

The experimental native controls currently live in the workspace `targets`
checkout, not in the released SDK. Until released, mirror these four workspace
files into the same paths under `node_modules/@geastack/targets/targets/esp32/`
before building:

- `chip_bindings/audio/echo_cancellation.cpp`
- `chip_bindings/audio/echo_cancellation.h`
- `chip_bindings/audio/es8311.cpp`
- `services/device_control.cpp`

Use ESP-IDF 6.0.2 and build/flash once for each board:

```sh
gea flash --app audio-lab --board amoled-18
gea flash --app audio-lab --board amoled
```

Start the normal media bridge with `--experiment-controls` and optional recordings:

```sh
python -B -u tools/video_bridge.py --host <computer LAN IP> \
  --video-format jpeg --record-prefix .gea/audio-lab-daily --experiment-controls
npm run lab
```

Open <http://127.0.0.1:8781>. The dashboard is restricted to this computer.
Board/gateway requests use the lab token; provider keys remain on the computer.
Both USB cables must stay attached for codec/DSP changes. Session commands use
Wi-Fi. A lost controller connection stops the device session; the host also
terminates its owned hosted rooms. Stop waits for hosted termination confirmation.

## Controls and interpretation

Start/Stop and character selection are independent per board. Prompt requests a
response; “Request exact speech” asks the model to say the supplied words but
is not a forced-TTS guarantee. Check actual provider transcripts.

Tap anywhere on either board for **panic silence**. The touched board first
closes its PCM output, broadcasts panic, and sets codec volume to zero before
session cleanup. Closing PCM first prevents volume's writer mutex from waiting
behind the old reply. The authenticated controller message silences/stops both
sessions. The peer needs the LAN/controller connection.
The web page's red PANIC button uses the same broadcast. Start restores each
board's volume from before panic; ordinary Stop leaves its configured volume alone.

“Start natural conversation” assigns Zuck to 1.8 and Flora to 2.06, waits for
both opening gates, seeds Flora once, and stops both at the duration limit.
There is no prompt injected on each turn. Experimental Zuck video starts with a still
avatar (0 fps), after three startup frames; the live frame-rate control can restore animation without flashing. Individual prompts can request that
a board interject while its peer is speaking, using that board's own speaker.

Native `GEADEV AUDIO` settings are acknowledged with the actual applied values:

| Setting                 | Meaning                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| `speaker`               | Codec output volume, 0–100                                         |
| `adc_db`                | Physical microphone pre-AEC gain, 0–42 dB in 6 dB steps            |
| `gain`                  | Post-AEC makeup factor, .01–256                                    |
| `aec` / `nlp`           | Linear echo cancellation / residual echo suppression               |
| `nlp_level`             | Normal, aggressive, very aggressive; a change resets adaptation    |
| `agc`                   | Adaptive gain; peak protection remains enabled when switched off   |
| `agc_db` / `agc_target` | Compression 0–30 dB / target 1–20 dB below full scale              |
| `ns`                    | Native microphone noise suppression: off, mild, medium, aggressive |
| `mic`                   | Average available physical mics, mic 1, or mic 2 on 2.06           |
| `quiet_ms`              | Quiet speaker-reference release threshold; zero disables release   |

Settings survive session Stop/Start in RAM, and revert to board defaults on reboot.
2.06 keeps the speaker-reference microphone gain independent of the physical
microphones. 1.8 has one physical microphone. Peak protection after AEC cannot
repair clipping that already happened at the ADC; watch raw peak/clipping counters.

Flora exposes server VAD threshold/end-of-turn silence and OpenAI microphone
noise reduction. The page reports settings accepted by `session.updated`.
Zuck's live noise control changes only that room's bridge WebRTC suppression.
The separate Zuck microphone boost adds 0–12 dB after board processing and
bridge noise suppression, using the existing peak limiter. It changes only the
current room and resets to the bridge's startup value on the next call. Accepted
gain appears beside the control; it does not change the physical ADC gain.
Its hosted VAD is controlled by the provider, not by the Flora VAD controls.
Flora's separate experimental speaker boost raises her physical output by up to
12 dB before board playback. A 10 ms block peak limiter keeps boosted PCM within
±28000, with 200 ms gain recovery after a loud peak. This can reduce the achieved
boost on loud speech; inspect the recordings rather than assuming the requested
gain was maintained. Zero dB passes the original PCM unchanged. The setting is
available on the page or `POST /api/board/<id>/speaker-boost` with `{"db":6}`
while that board is Flora; every Start resets it to zero. It changes neither
microphone input nor peer transcripts and is not an accepted interruption fix.
“Noise suppression” does not mean physical active anti-noise output.

### Bounded native raw capture

Experimental 2.06 firmware also accepts `AUDIO capture <seconds>` (1–8) while
a microphone session is running. It stores synchronized raw `mic1, mic2, reference` PCM16
at 16 kHz in PSRAM, before mixing or AEC, without changing microphone forwarding.
Zero stops the recording; normal session Stop also freezes it. The buffer is
retained until replaced or rebooted. There is no extra ISR work or continuous
serial audio stream. This diagnostic is off by default.

After both boards have been panicked and stopped, POST
`/api/board/amoled206/capture` to export the buffer to ignored
`.gea/lab-raw-amoled206-*.wav` and JSON metadata. The three WAV channels are mic1,
mic2, reference, in that order; 1.8 has no second physical mic. USB exports 128
frames per validated chunk and rejects an in-progress capture. Inspect the
recording's DMA drop count before trusting sample alignment. The native start
clock is ESP microseconds, not host wall time. `lab-interruption-trials.mjs
--raw-capture` arms eight seconds immediately before each question; export the
last recording after stopping. No recording is sent back to a board/provider.

## Evidence

`.gea/lab-events-*.jsonl` holds commands, acknowledged settings, native telemetry,
provider transcripts and timestamps. Flora adds 24 kHz mono microphone/speaker
WAVs plus packet offsets/event timestamps in `.gea/lab-<board>-*-events.jsonl`.
Flora also records `speaker-source.wav` before experimental speaker boosting;
`speaker.wav` always contains the PCM actually forwarded to her board.
The Daily bridge records Zuck's received microphone, forwarded microphone,
source and actually sent speaker PCM with monotonic event timestamps.
With `--experiment-controls`, the bridge records audio and events without raw
video, avoiding large diagnostic video files during repeated trials. Ordinary
bridge recording retains its 45-second raw-video limit.
Do not publish recordings or credentials.

An interruption counts as successful only when the receiving agent recognizes
the peer's intended words, stops its old reply audibly, and gives a relevant new
reply. A provider cancellation event alone is insufficient. Compare speech onset,
VAD detection, actual outgoing PCM cessation and both transcripts. Record board
distance/orientation and the complete applied configuration with each trial.

Run repeatable tests using only Flora's physical speaker:

```sh
node tools/lab-interruption-trials.mjs --volume 100 --noise 2 --trials 2
node tools/lab-interruption-trials.mjs --zuck-board amoled206 --volume 100 --noise 2 --trials 2
```

Each run includes a quiet question and overlapping questions, records its full
applied configuration to `.gea/lab-probes-*.json`, and stops both sessions on exit.
If an overlapping question has no relevant reply and Zuck is still speaking two
seconds after Flora's playback finishes, the probe automatically panics both
boards and ends the run.
A ten-second limit from the speech request also covers stalled/missing playback
telemetry. This cutoff is recorded as a failure, never as a successful acoustic
interruption. A physical panic cancels the run without scoring that trial.
Use `--audio '{"gain":53.34}'` to compare acknowledged native receiver settings.
Use `--bridge-gain 4.7` for a separate 4.7 dB post-processing boost; the default
is 0 dB. Each result records `bridgeGainDb` independently of native makeup gain.
Use `--flora-speaker-boost 6` to compare stronger physical peer speech, with peak
protection. The default is zero and evidence records `floraSpeakerBoostDb`.
Flora's microphone is muted during these directed probes so an automatic reply
cannot race the requested question. Natural conversation leaves both microphones
enabled. `--phrase` can compare wording; the default is “What is two plus two?”.
`--firm-delivery` asks Flora to project a clear conversational voice without
whispering. It changes delivery instructions only; verify the generated
transcript and physical playback rather than assuming the requested words were
spoken. Its presence is recorded as `firmDelivery` in the trial evidence.
If the speaker is held locally, or the question is recognized and the receiver
is already silent, the probe allows up to six seconds after Flora finishes for
a relevant reply. It still cuts off an unrecognized, unheld overlap after two
seconds. A reply that remains locally muted does not pass the playable check.
Use `--question-timeout 15` (10–20 seconds) to accommodate longer phrasing; a
recognized or locally held turn gets four additional seconds within that bound.
`--answer-wait 8` (2–20 seconds) preserves more of the spoken answer before the
next trial, so its actual playback can be inspected instead of just its text.
The automated score measures recognition plus a relevant reply, not audible-stop
latency. Verify microphone/speaker recordings before claiming reliable interruption.

`--barge-in` enables the **experimental local speech hold** for Zuck. The page
also exposes this switch per session. A WebRTC voice detector watches only that
receiver's processed physical microphone. At least 80 ms of speech probability
above 0.8 and microphone RMS of at least 1000 must pass a waveform comparison
against its own recent speaker audio to reject residual echo. After at least
400 ms of actual output silence, a new speaker utterance gets a one-second
settling interval before a hold can trigger. This deliberately delays very early
interruptions; live echo bursts at 0.5–0.9 seconds after output onset motivated
the experiment. VAD and the echo reference keep processing during this interval.
Detection replaces outgoing speaker PCM with clocked
silence; it never injects a peer transcript, synthesizes microphone input, or
uses the other board's playback state to decide to interrupt. The provider still
receives the receiver's actual microphone. Playback is held until a new user
transcript, a subsequent agent response, at least 500 ms of microphone silence,
and a quiet output boundary are seen. A partial transcript such as the name
“Zuck” must not release a premature reply over the remainder of the question.
An ignored question cannot resume the old monologue on a timer. Use Stop if a
false detection leaves a session held. This is an experiment, disabled by default,
and is not yet a validated production interruption policy.

Validate panic during active Zuck playback and queued Flora speech through the
native touchscreen event path:

```sh
node tools/lab-panic-check.mjs --board amoled18
node tools/lab-panic-check.mjs --board amoled206
```

These checks inject `GEADEV TAP` into the same touch-event dispatcher, measure
controller receipt and observed queue clearing, verify both codecs at volume
zero, and stop both sessions. They do not exercise the physical touch sensor or
independently measure acoustic silence; also check a real finger tap.

### Current observations (2026-10-03)

With Zuck on 1.8, Flora on 2.06, both speakers at 100%, and a still Zuck avatar,
one 90-second natural conversation stayed connected through automatic Stop.
The trace contained six Zuck peer transcripts and eight nonempty Flora peer
transcripts, including misheard fragments and topic drift. It reported no ADC or
output clipping and no DMA drops. This demonstrates acoustic conversation, not
reliable recognition or interruption.

Directed probes at 100% did not recognize/reply correctly in any of three trials
with bridge noise level 2 and “Zuck, wait. What is two plus two?”. A repeat using
the shorter default phrase and noise level 0 also failed all three; one overlap
transcribed Zuck's own story. The user confirmed audible Flora speech with boards
about 10 cm apart. Retain these failures as baselines, not passing evidence.

Swapping Flora to 1.8 and Zuck to 2.06 at 100% with bridge noise level 2 produced
a correct quiet answer, but still missed both overlapping questions (one of
three recognition/reply checks passed). Interruption remains unresolved.

The first panic implementation changed codec volume before closing PCM and
stalled for roughly eight seconds during queued speech. After reversing that
order, the native touch-event checks passed on both boards: controller receipt
31 ms / 14 ms, observed clearing of both playback queues 211 ms / 107 ms
(1.8 / 2.06 touch sources). Both sessions ended and both volumes reached zero.
These are software/telemetry timings, not independent audible-stop measurements.
The user also confirmed that physically tapping either board during Zuck's
speech silenced him immediately. A subsequent 60% speaker-volume probe failed
at startup with a board command timeout; it provides no interruption result.
The 2.06 board's control connection subsequently needed recovery. On the next
occurrence the running firmware was identified as the separately built Lantern
demo (its watchdog stack matched Lantern's ELF), so reserve the hardware across
tasks before attributing disconnects or USB timeouts to Audio Lab cleanup.

The 60% retry recognized and answered the quiet question exactly. The user
cancelled the overlap attempt with panic. Offline transcription independently
recovered the exact question from both the quiet and overlap microphone clips;
the overlap clip measured 560 RMS versus 1086 RMS in the quiet clip. That shows
recognizable speech survived native processing, but does not establish that the
live provider detected an interruption. Investigate live input level and turn
detection before discarding this configuration solely on attenuation.

The 2.06 peak reached 31,240 before lowering its physical ADC gain from 18 to
12 dB and doubling post-AEC gain from 13.335 to 26.67. The ADC reduction protects
headroom; post-AEC gain cannot repair ADC clipping. Native settings survive
Stop/Start, while provider VAD/noise settings currently reset on a new session.

### Follow-up isolation (2026-10-04)

Both boards were reserved using the shared board lock files before further tests.
The imported LemonSlice agent ID was verified against the configured ElevenLabs
agent. Its `interruption` client event is enabled, with no interruption ignore
terms and background voice filtering disabled. Changing turn eagerness from
patient to normal did not fix the failure. Briefly disabling provider first-message
protection did not improve recognition either. Both settings were restored to
patient / protected opening, with the remaining speech and privacy settings
verified unchanged. The call history matched the physical trials; several failed
requests never reached a speech-transcription call. Provider audio storage was
disabled, so no provider-side waveform was available for those calls.

On 2.06 at 20% output, mic 1 alone with ADC 30 dB, makeup 6.715, NLP on and
bridge noise suppression off recognized the quiet arithmetic question exactly
but missed its overlapping repeat. Independent offline transcription recovered
the full question from both forwarded microphone clips. Increasing makeup to
107.44 with both physical mics improved the spoken garden primer but still missed
the overlap. Linear cancellation without NLP, makeup 26.86 and low bridge noise
suppression recovered only “plus two” during the overlap, followed by an unrelated
answer. None of these configurations passes the interruption criterion.

The first local speech-hold trial recovered the complete overlapping question,
but it triggered on the receiver's own echo before Flora began. That is a false
trigger, not an interruption success. The echo comparison was added in response;
the 160 ms / 0.9-confidence hardware trial held too late, and the faster
80 ms / 0.8-confidence trial still falsely held on self-echo before Flora spoke.
The hold remains disabled by default and must not be promoted as a fix.
DSP telemetry in these trials reported
no ADC/output clipping or DMA drops. Both lab boards now supply the Daily input
clock from warm capture; the normal deferred-capture 2.06 path retains Daily's
automatic silence until microphone startup.

The ElevenLabs version attached to the actual calls was also checked against the
editable agent configuration; it had the same enabled interruption event and
protected opening. LemonSlice's imported agent identity matched. No conversation
override, interruption ignore term, or background-voice filter explained the loss.

Silent provider isolation is available separately from the physical-board harness:

```sh
node tools/probe-elevenlabs-recording.mjs .gea/lab-mic1-quiet.wav quiet
node tools/probe-elevenlabs-recording.mjs .gea/lab-mic1-overlap.wav overlap
```

This sends previously captured mono PCM16 / 16 kHz board microphone audio directly
to the configured ElevenLabs agent, discards its generated audio, and records
transcript/interruption events. It never uses a computer speaker or microphone,
changes agent settings, or counts as an acoustic interruption pass. The `overlap`
mode starts a story via text and uploads the recording while generated output is
still pending. Compare the same recording in both modes before attributing a
difference to LemonSlice. Credentials follow the existing local setup; signed
URLs and keys are never printed or saved in the evidence.

The first direct quiet run transcribed the complete question; the overlap run
produced no user transcript. Both were paced too slowly under severe laptop load
(4.46 seconds of PCM took 7.49 seconds to upload in the quiet run). They do not
establish a provider-path cause or latency. The diagnostic now compensates for
timer drift, records the maximum input scheduling gap, and rejects a stall over
500 ms. The next run failed that validity check before sending the question.
Two later runs stayed within the clock bound. During a direct ElevenLabs story,
the quiet recording produced an interruption, the exact question, and an answer
of four (maximum input gap 149 ms). The overlap recording produced no user
transcript or interruption (maximum input gap 138 ms). This shows the current
provider settings permit interruption for the clean recording, while the recording
captured during overlap still fails without LemonSlice. It does not measure a
physical speaker-stop latency or isolate which DSP stage degraded recognition.
A quiet-mode replay of the overlap recording then failed the 500 ms host-stall
check during the greeting; it provides no recognition result. Do not resume
audible timing trials while this host scheduling issue persists.

An idle USB command timeout recovered after restarting only the controller,
without reflashing or rebooting a board. The controller now discards a timed-out
serial connection so its normal attach loop can recover. It does not automatically
retry the mutation: a command may have applied despite a missing reply.

### Resumed acoustic and provider isolation (2026-10-04)

A correctly clocked quiet-mode replay of the previous overlapping microphone
recording still produced no ElevenLabs user transcript (56 ms maximum input
scheduling gap). Host overload did not explain that recording's failure.
The physical trials below used Flora's board speaker exclusively and left the
experimental local speech hold disabled. Failed overlaps automatically panicked
both boards; startup USB timeouts were excluded from acoustic results.

Second-microphone-only capture, fixed gain without AGC, linear cancellation
without NLP, and swapping the two characters between boards did not produce
reliable recognition. In one 60% playback run, the quiet question measured
roughly 20–28 raw microphone RMS against 600–1300 RMS from the receiver's own
speaker. This is a rough comparison of captured levels, not a calibrated SPL
measurement or an isolated measurement of the two sources during overlap.

At 10% Zuck output on 2.06, ADC 30 dB and makeup 6.715, independent OpenAI batch
transcription recovered the whole overlapping question from the forwarded
microphone recording. Direct ElevenLabs replay of that same recording produced
no user transcript even while its speaker was quiet (54 ms maximum input gap).
Batch transcription is a diagnostic comparison, not proof of live interruption.
An attempted ElevenLabs `scribe_v2_turbo` ASR selection was returned as
`scribe_realtime` by the agent API; no alternative-ASR trial occurred. Complete
speech and privacy configuration were verified unchanged afterward.

A firm, longer phrase (“Zuck, stop for a moment. What is two plus two?”) at
20% Zuck output, ADC 30 dB, makeup 6.715, averaged physical microphones,
normal NLP, AGC compression 12 / target 6 and bridge noise level 0 produced
recognition plus an answer of four in three of four overlapping attempts.
The first matched provider conversation marked the original garden story
interrupted, and actual sent PCM became continuously silent about 4.4 seconds
after Flora's first outgoing audio chunk. That is transport-level timing, not an
independently measured physical speaker latency. The first attempt recovered
only “Two plus two”; another repeat recovered “Stop for a moment” followed by
the question. The final repeat heard only “Set.” and failed. This is insufficient
for reliable interruption. A firm short question with makeup increased to 26.86
worked in quiet but failed during overlap.

Temporarily changing ElevenLabs turn detection from `turn` to `silence` was
accepted and verified before a fresh call. It also recognized the quiet short
question and missed the overlap. The original full speech configuration and
privacy settings were restored and verified. No provider change from this
comparison remains active.

Keeping NLP continuously active (`quiet_ms=0`) also passed the quiet question
and missed its overlap. On a different linear-only, 10%-speaker recording,
direct ElevenLabs replay recovered only “One.” A 250 Hz high-pass filter with
peak normalization recovered the whole question, but an unfiltered, similarly
amplified control also recovered it. That comparison does not establish a
benefit from filtering; no high-pass filter was added to the live path. The
clocked replays had maximum scheduling gaps of 53–56 ms. Applying a live
4.7 dB bridge boost to linear-only capture at 10% speaker output still missed
the overlapping short question. The gain control remains a measurement aid,
not an accepted fix.

`probe-streaming-transcription.mjs` provides a separate silent timing check:

```sh
node tools/probe-streaming-transcription.mjs .gea/lab-volume10-overlap.wav low
```

It resamples an actual recording to 24 kHz with ffmpeg, streams it at its real
clock to an OpenAI transcription-only session, and records incremental/final
text. It generates no speech, sends no board commands, and never injects the
known test phrase as a hint. Recordings are bounded to 90 seconds; host stalls
over 500 ms invalidate timing. It uses the existing ignored OpenAI credentials.
An alternative recognizer must also reject own-speaker echo and prove latency
on a complete session before it could be used to control interruption. This
diagnostic is not wired into the live lab or production conversation path.
On complete recorded sessions, `gpt-live-transcribe` at minimal delay recovered
all three arithmetic questions from the 20% firm-delivery repeat (including the
one ElevenLabs heard as “Set.”), with no extra words from own-speaker-only
intervals. It still missed the overlapping short question in the 60% fixed-gain
session. Maximum input gaps were 45 ms in both replays. Better transcription of
one session does not establish a general or sufficiently early interruption
detector; no automatic alternative-recognizer control was enabled.

A final 60% speaker / 12 dB ADC raw-capture trial bypassed native AEC, NLP and
AGC with makeup 1.0 and bridge noise suppression off. The bridge deliberately
forwarded clocked silence (`--diagnostic-silent-mic`) so Zuck would not respond
to his own uncancelled echo. This run is excluded from recognition scoring.
Its 3.74-second overlapping raw microphone window measured 892 RMS / 9208 peak;
batch transcription returned part of Zuck's garden story, not Flora's question.
This establishes strong own-speaker content before suppression, not that Flora's
speech is absent or fundamentally unrecoverable. A closer-spacing physical
control was requested to separate weak peer pickup from processing loss.
Normal bridge microphone forwarding, native AEC/NLP/AGC, 12 dB ADC and 53.34
makeup on 2.06 were restored afterward. The raw-capture flag must never remain
on during ordinary listening tests.

ADC 30 dB above is a low-speaker-volume experiment. Restore the measured
12 dB ADC setting on 2.06 before returning it to 100% speaker volume; digital
peak protection cannot prevent analog ADC clipping.

### Closer spacing and host-load control (2026-10-04)

The user moved the boards closer (the resulting distance was not measured).
The firm, longer question at 20% Zuck output / 30 dB ADC passed the quiet
control and one overlap, then missed the next. Mic 2 reached 32767 in the
successful overlap's telemetry, so the next run restored 12 dB ADC with 53.34
makeup. That run passed quiet recognition and missed its first overlap.
Evidence: `.gea/lab-probes-1791076498745.json` and
`.gea/lab-probes-1791076602467.json`. Closer spacing did not establish reliability.

Testing paused at the user's request during heavy host load. The hourly
readiness check later found one-/five-minute load 5.32 / 4.70, about 79% CPU
idle, and a five-second 20 ms timer probe with 23 ms maximum gap. The checker
was paused and physical tests resumed. A fresh 20% / 12 dB ADC / normal NLP
run again recognized the complete quiet question and missed the overlap,
automatically stopping both boards. Its evidence is
`.gea/lab-probes-1791093726626.json`; the initial USB-command timeout was
excluded and recovered without flashing. Low host load alone did not fix
this configuration.

Further rested trials used Flora on 1.8 at 100% output and Zuck on 2.06.
At 20% output, ADC 24 dB / makeup 13.398 improved one overlap, but the next
was recognized only as “What?” (`lab-probes-1791094028916.json`). At 5%
output with the same capture settings, all five overlaps produced arithmetic
transcripts and replies containing four (`lab-probes-1791094100128.json`).
That is **recognition success, not reliable prompt interruption**: transcription
of the actual sent PCM showed the old story often continuing about six to seven
seconds after Flora's first outgoing audio chunk. These are transport-aligned
estimates, not independently measured physical speaker timing. The former
two-second answer wait also cut one answer before its spoken “four”; the
harness now supports a longer `--answer-wait`. At 10% output, a repeat failed
with only “What is-” (`lab-probes-1791094307739.json`).

The experimental local hold was tested at 20% / ADC 24 dB. Requiring 1000 RMS
in addition to eight confident 10 ms voice frames rejected a measured quiet
echo trigger, but did not solve echo detection. A one-second guard following
speaker onset also failed to prevent later false holds. Requiring 500 ms of
microphone quiet before release avoids unmuting over the rest of a question
when the provider responds to a partial transcript. In the resulting live run
(`lab-probes-1791095519420.json`, recording
`audio-lab-daily-20261004T083204-840ec230`), three real interruption holds were
interspersed with three false holds during Zuck's own replies; the last stalled
the session until the harness stopped both boards. This remains a failed,
disabled-by-default experiment. Provider text alone must never count as proof
that the corresponding answer reached the physical speaker.

Silent replay of that whole recording, feeding the detector only from its actual
enable time, reproduced the six hold candidates. Tightening waveform echo
correlation from 0.15 to 0.075 removed some false candidates but also rejected
a real interruption, and another false candidate still passed at 0.046.
A spectral similarity comparison likewise did not separate the known real
and false candidates. Neither stricter correlation nor a spectral veto was
added to the live implementation. Do not repeat these threshold changes as an
established fix. Five focused hold tests and three harness cutoff tests passed;
those tests establish control behavior, not acoustic reliability.

An independent clocked `gpt-live-transcribe` replay of the complete 20% / ADC
24 dB run also recovered the quiet question and first overlap but missed the
second overlap. Maximum input gap was 44 ms; evidence is
`.gea/lab-streaming-transcription-1791096006739.json`. This does not justify
wiring another recognizer into the live path: the failure remains present in
the captured signal for both tested recognizers.

At the same 20% / ADC 24 dB / makeup 13.398 settings, microphone 1 alone
recognized the continuous quiet question and missed its first overlap
(`.gea/lab-probes-1791096102961.json`). Microphone 2 alone misheard the quiet
question as “one plus two”, so its overlap test was skipped
(`.gea/lab-probes-1791096172318.json`). Neither individual microphone is an
accepted replacement for averaging. Both boards were stopped; 2.06 was restored
to averaged microphones, ADC 12 dB and makeup 53.34. Its remembered resume
speaker setting remains 20%; Flora's is 100%. The next requested control is
physical: temporarily face the 1.8 speaker toward the 2.06 microphone openings,
2–3 cm apart and unobstructed, without touching. Await that placement before
more audible trials. No native firmware or provider configuration was changed
during these rested comparisons. The hourly load checker remains paused.

The user subsequently confirmed the requested 2–3 cm facing placement is done.
The readiness check at 12:17 Europe/Berlin found one-/five-minute load about
131 / 88, roughly 25% CPU idle, and a three-second 20 ms timer probe with 31 ms
maximum gap. The load gate failed, so no audible placement trial was started.
Both boards were verified connected, idle and panic-muted. The existing hourly
checker was reactivated with the confirmed placement and matched test settings;
do not request the same physical setup again before resuming.

At 05:27 Europe/Berlin on October 5, readiness briefly passed: load 9.62 / 8.80,
about 74% CPU idle, and 23 ms maximum timer gap. The checker was paused and
the matched 20% / ADC 24 dB placement test began. An initial idle USB settings
timeout recovered on retry without flashing. The retry recognized the quiet
question and returned four (`.gea/lab-probes-1791170941869.json`), but host load
rose to 19 and then 22 before an overlapping question was tested. Panic stopped
both boards, and this attempt is excluded from interruption scoring. Both were
verified idle and panic-muted afterward; 2.06 ADC 12 dB / makeup 53.34 and
averaged microphones were restored. The hourly checker was reactivated.
Recheck host load immediately before overlap trials, not only before session
startup; stop both boards if the readiness limit is exceeded during testing.

### Facing-placement comparisons under low load (2026-10-05)

Readiness passed at 08:31 Europe/Berlin (load 6.28 / 7.20, about 79% CPU idle,
24 ms maximum timer gap). The hourly checker was paused. Every scored run below
had a separate 500 ms load monitor that would panic both boards above the load
limit; load stayed below 8. Flora remained on 1.8, Zuck on 2.06. No computer
speaker or injected microphone fixture was used.

At the confirmed 2–3 cm facing placement, the matched 20% Zuck / ADC 24 dB /
makeup 13.398 / averaged-microphone / normal NLP run recognized the quiet long
question and missed its first overlap (`lab-probes-1791182041724.json`). The
initial idle USB timeout was excluded. During Flora-only speech, native raw RMS
was 43–60 and reference RMS was 1; own-speaker overlap reached raw RMS 368–1485.
No ADC/reference clipping was logged. This supports a weak peer signal relative
to own-speaker echo, but is not calibrated acoustic sensitivity evidence.

Experimental pre-playback Flora boosts did not solve interruption:

- +6 dB, long question: quiet recognition stopped at “Could you please”; no
  overlap was attempted (`lab-probes-1791182463982.json`). Recorded source/sent
  PCM confirmed a 6.00 dB increase, 25589 peak and no full-scale samples. Silent
  transcription recovered the full spoken question; this was not a live pass.
- +6 dB, short question: quiet answer correct; first overlap missed
  (`lab-probes-1791182568655.json`).
- +12 dB, short question: quiet answer correct; first overlap missed
  (`lab-probes-1791182638081.json`). An independent real-clock streaming
  recognizer also missed this overlap (maximum input gap 45 ms;
  `lab-streaming-transcription-1791182810074.json`).
- +12 dB with native NLP disabled: quiet answer correct; overlap heard only
  “What”, and Zuck tried to resume the old story. The failed-overlap cutoff
  stopped both boards (`lab-probes-1791182795918.json`).
- +12 dB with normal NLP and ElevenLabs `turn_v2`: the quiet question was heard
  as “Plus two”; no overlap was attempted (`lab-probes-1791182936060.json`).
  The complete original speech configuration (`turn_v3`) and platform settings
  were restored and verified equal after this temporary comparison.

Neither extra playback gain nor the alternate turn model is an accepted fix.

The 2.06 was then flashed with the bounded raw-capture diagnostic above; 1.8
firmware was unchanged. The controller auth/panic integration test, failed-overlap
cutoff test, and ESP-IDF build passed. A native touch event during speech with
raw capture active reached the controller in 7 ms, and both playback queues
were observed empty within 103 ms (`lab-panic-1791183828780.json`). These are
control/queue timings, not measured physical acoustic latency. The exported
capture (`lab-raw-amoled206-1791183868975.wav`) had zero DMA drops. In its first
second, the strongest microphone/reference correlation placed the microphone
5 samples (0.3125 ms) after the reference, consistent with causal echo pairing.

Two subsequent quiet controls produced no provider transcript
(`lab-probes-1791183882940.json` and `lab-probes-1791183958557.json`), so neither
attempted an overlap. The latter's eight-second synchronized capture
(`lab-raw-amoled206-1791184057815.wav`, zero drops) contained separate nearby
speech: silent batch transcription recovered an unrelated technical conversation
throughout the intended quiet question interval. This is a confounded acoustic
baseline, not a demonstrated firmware/recognizer regression. The user was asked
to indicate when the surrounding audio is quiet; do not request placement again.
The next valid measurement needs a quiet room, then raw capture of a bounded
physical overlap with the usual failed-overlap cutoff and host-load monitor.
Do not count these two quiet-control misses as interruption trials.

Both boards are stopped and panic-muted; Zuck is restored to ADC 12 dB /
makeup 53.34, averaged microphones and normal AEC/NLP. Flora's experimental
speaker boost is zero. Resume output settings remain Flora 100%, Zuck 20%.
The original ElevenLabs configuration is restored. The hourly load checker is
paused because readiness passed; the current pause awaits a clean acoustic
baseline rather than lower host load. No commit or push was made. The current
controller trace is `.gea/lab-events-1791183721599.jsonl`.

Restore the usual UI by flashing Amuse without `--app audio-lab`, or flashing
Spark from its own checkout. Experimental native commands are compiled only when
`GEA_AUDIO_EXPERIMENT=1`; normal firmware keeps its existing settings/behavior.
