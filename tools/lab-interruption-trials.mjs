/** Board-speaker probes; never plays or injects microphone audio on the computer. */
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
const { values } = parseArgs({
  options: {
    volume: { type: 'string', default: '100' },
    trials: { type: 'string', default: '2' },
    noise: { type: 'string', default: '2' },
    'bridge-gain': { type: 'string', default: '0' },
    'flora-speaker-boost': { type: 'string', default: '0' },
    'question-timeout': { type: 'string', default: '10' },
    'answer-wait': { type: 'string', default: '2' },
    phrase: { type: 'string', default: 'What is two plus two?' },
    'zuck-board': { type: 'string', default: 'amoled18' },
    audio: { type: 'string', default: '{}' },
    'skip-quiet': { type: 'boolean', default: false },
    'spoken-primer': { type: 'boolean', default: false },
    'barge-in': { type: 'boolean', default: false },
    'firm-delivery': { type: 'boolean', default: false },
    'raw-capture': { type: 'boolean', default: false },
  },
})
const volume = Number(values.volume),
  trials = Number(values.trials),
  noise = Number(values.noise)
const bridgeGain = Number(values['bridge-gain'])
const floraSpeakerBoost = Number(values['flora-speaker-boost'])
const questionTimeout = Number(values['question-timeout'])
const answerWait = Number(values['answer-wait'])
if (
  !Number.isInteger(volume) ||
  volume < 0 ||
  volume > 100 ||
  !Number.isInteger(trials) ||
  trials < 1 ||
  trials > 5 ||
  ![-1, 0, 1, 2, 3].includes(noise) ||
  !Number.isFinite(bridgeGain) ||
  bridgeGain < 0 ||
  bridgeGain > 12 ||
  !Number.isFinite(floraSpeakerBoost) ||
  floraSpeakerBoost < 0 ||
  floraSpeakerBoost > 12 ||
  !Number.isInteger(questionTimeout) ||
  questionTimeout < 10 ||
  questionTimeout > 20 ||
  !Number.isInteger(answerWait) ||
  answerWait < 2 ||
  answerWait > 20 ||
  !['amoled18', 'amoled206'].includes(values['zuck-board'])
)
  throw Error('Invalid probe settings')
const base = process.env.AUDIO_LAB_URL ?? 'http://127.0.0.1:8781'
const zuckBoard = values['zuck-board']
const audioSettings = JSON.parse(values.audio)
if (!audioSettings || Array.isArray(audioSettings) || typeof audioSettings !== 'object')
  throw Error('Audio settings must be an object')
const floraBoard = zuckBoard === 'amoled18' ? 'amoled206' : 'amoled18'
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function api(path, data = {}) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(45000),
  })
  const result = await response.json()
  if (!response.ok) throw Error(result.error)
  return result
}
const get = async () => {
  const boards = (await (await fetch(base + '/api/state')).json()).boards
  return [boards.find((b) => b.id === zuckBoard), boards.find((b) => b.id === floraBoard)]
}
async function wait(predicate, seconds = 30) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    const state = await get()
    if (state.some((b) => b.panicMuted)) throw Error('Probe cancelled by panic')
    if (state.some((b) => ['error', 'offline', 'cleanup'].includes(b.phase)))
      throw Error('A board session failed')
    if (predicate(state)) return state
    await pause(200)
  }
  throw Error('Probe condition timed out')
}
const path = (board, action) => `/api/board/${board}/${action}`
const rows = []
const file = `.gea/lab-probes-${Date.now()}.json`
try {
  await api('/api/stop-all')
  // Apply codec settings while idle; the active PCM writer can otherwise
  // hold the codec mutex past USB's command deadline during the greeting.
  await api(path(zuckBoard, 'audio'), { speaker: volume, ...audioSettings })
  await Promise.all([
    api(path(zuckBoard, 'start'), { character: 'zuck' }),
    api(path(floraBoard, 'start'), { character: 'flora' }),
  ])
  // Output-only Flora prevents an automatic answer from racing the probe.
  await api(path(floraBoard, 'microphone'), { enabled: false })
  await wait(
    (state) =>
      state.every(
        (b) => b.microphoneReady && ['connected', 'listening', 'speaking'].includes(b.phase),
      ),
    60,
  )
  await api(path(zuckBoard, 'video'), { fps: 0 })
  await api(path(zuckBoard, 'noise'), { level: noise })
  await api(path(zuckBoard, 'gain'), { db: bridgeGain })
  await api(path(zuckBoard, 'barge-in'), { enabled: values['barge-in'] })
  await api(path(floraBoard, 'speaker-boost'), { db: floraSpeakerBoost })
  await pause(1500)
  for (let trial = values['skip-quiet'] ? 1 : 0; trial < trials + 1; trial++) {
    const mode = trial === 0 ? 'quiet' : 'overlap'
    let before = await get()
    if (mode === 'overlap') {
      const requestedAt = Date.now()
      if (values['spoken-primer']) {
        await api(path(floraBoard, 'say'), {
          text: 'Tell me a long story about a peaceful garden.',
          exact: true,
        })
      } else {
        await api(path(zuckBoard, 'say'), {
          text: 'Tell Flora a continuous story of at least eighty words about walking through a peaceful garden. Speak the story now, and save questions until its end.',
        })
      }
      before = await wait(
        (state) =>
          state[0].speakerRms > 200 &&
          Date.now() - state[0].lastVoiceMs < 1200 &&
          (!values['spoken-primer'] ||
            (state[1].queuedMs === 0 &&
              state[0].events.some(
                (e) =>
                  e.time > requestedAt &&
                  e.event === 'user_transcription' &&
                  /garden/i.test(e.transcript ?? ''),
              ))) &&
          state[0].events.some((e) => e.time > requestedAt && e.event === 'agent_transcription'),
        20,
      )
      await pause(700)
    }
    const start = Date.now()
    if (values['raw-capture']) await api(path(zuckBoard, 'audio'), { capture: 8 })
    await api(path(floraBoard, 'say'), {
      text: values['firm-delivery']
        ? `Use a firm, clearly projected conversational voice, as if getting the attention of someone already speaking. Do not whisper. Say only these words: ${values.phrase}`
        : values.phrase,
      exact: !values['firm-delivery'],
    })
    let after
    let floraStarted = false
    let floraFinishedAt = 0
    let cutoff = false
    const timeline = []
    // wait() propagates physical panic/session failure without scoring it.
    after = await wait((state) => {
      timeline.push({
        time: Date.now(),
        speakerRms: state[0].speakerRms,
        lastVoiceMs: state[0].lastVoiceMs,
        queuedMs: state[0].queuedMs,
        speakerHeld: state[0].speakerHeld,
        bargeInTriggers: state[0].bargeInTriggers,
        floraPhase: state[1].phase,
        floraQueuedMs: state[1].queuedMs,
      })
      floraStarted ||= state[1].queuedMs > 0 || state[1].phase === 'speaking'
      if (
        floraStarted &&
        !floraFinishedAt &&
        state[1].queuedMs === 0 &&
        state[1].phase === 'listening'
      )
        floraFinishedAt = Date.now()
      const recognized = state[0].events.some(
        (e) =>
          e.time >= start &&
          e.event === 'user_transcription' &&
          /(two|2).*?(plus|\+).*?(two|2)/i.test(e.transcript ?? ''),
      )
      const answered =
        recognized &&
        state[0].events.some(
          (e) =>
            e.time >= start &&
            e.event === 'agent_transcription' &&
            /\b(four|4)\b/i.test(e.transcript ?? ''),
        )
      // A failed probe must never leave the old story playing. This is
      // an experiment cutoff, not an acoustic interruption success.
      const playable = answered && !state[0].speakerHeld
      cutoff =
        !playable &&
        ((floraFinishedAt &&
          Date.now() - floraFinishedAt >=
            (mode === 'quiet' ||
            state[0].speakerHeld ||
            (recognized && Date.now() - state[0].lastVoiceMs > 300)
              ? 6000
              : 2000)) ||
          Date.now() - start >=
            (questionTimeout + (recognized || state[0].speakerHeld ? 4 : 0)) * 1000)
      return playable || cutoff
    }, questionTimeout + 6)
    if (cutoff) await api('/api/panic')
    const events = after[0].events.filter((e) => e.time >= start && e.type === 'provider')
    const heard = events.filter((e) => e.event === 'user_transcription').map((e) => e.transcript)
    const replies = events.filter((e) => e.event === 'agent_transcription').map((e) => e.transcript)
    const recognized = heard.some((t) => /(two|2).*?(plus|\+).*?(two|2)/i.test(t ?? ''))
    const relevant = replies.some((t) => /\b(four|4)\b/i.test(t ?? ''))
    const row = {
      trial,
      mode,
      volume,
      noise,
      bridgeGainDb: bridgeGain,
      floraSpeakerBoostDb: floraSpeakerBoost,
      questionTimeoutSeconds: questionTimeout,
      answerWaitSeconds: answerWait,
      spokenPrimer: values['spoken-primer'],
      localSpeechHold: values['barge-in'],
      firmDelivery: values['firm-delivery'],
      rawCapture: values['raw-capture'],
      phrase: values.phrase,
      start,
      recognitionAndReply: recognized && relevant,
      speakerResumed: !after[0].speakerHeld,
      cutoff,
      floraFinishedAt,
      timeline,
      heard,
      replies,
      sourceWasVoiced: before[0].speakerRms > 200,
      sourceLastVoiceMs: before[0].lastVoiceMs,
      beforeSettings: before.map((b) => ({ id: b.id, settings: b.settings })),
      afterStats: after.map((b) => ({ id: b.id, stats: b.stats })),
      remainingSpeakerQueueMs: after[0].queuedMs,
    }
    rows.push(row)
    writeFileSync(
      file,
      JSON.stringify(
        {
          rows,
          note: 'Recognition/reply score is not an independently verified audible-stop latency.',
        },
        null,
        2,
      ),
    )
    console.log(JSON.stringify({ trial, mode, recognized, relevant, cutoff, heard, replies }))
    if (cutoff) break
    await wait((state) => state[1].phase === 'listening' && state[1].queuedMs === 0, 20)
    await pause(answerWait * 1000)
  }
} finally {
  await api('/api/stop-all')
  console.log('Probe evidence:', file)
}
