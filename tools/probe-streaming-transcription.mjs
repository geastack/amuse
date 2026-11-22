#!/usr/bin/env node
// Silent, clocked transcription of actual board recordings. No board commands.
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'

const [file, delay = 'low'] = process.argv.slice(2)
if (!file || !['minimal', 'low', 'medium', 'high', 'xhigh'].includes(delay))
  throw Error('Usage: node tools/probe-streaming-transcription.mjs recording.wav [delay]')
const converted = spawnSync(
  'ffmpeg',
  [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    file,
    '-f',
    's16le',
    '-ac',
    '1',
    '-ar',
    '24000',
    'pipe:1',
  ],
  { maxBuffer: 48000 * 91, timeout: 15000 },
)
if (converted.status !== 0) throw Error('Could not decode the recording with ffmpeg')
const pcm = converted.stdout
if (!pcm.length || pcm.length > 48000 * 90)
  throw Error('Use a nonempty recording of at most 90 seconds')
const env = {
  ...parseEnv(readFileSync('../spark/.env', 'utf8')),
  ...parseEnv(readFileSync('.env', 'utf8')),
  ...process.env,
}
if (!env.OPENAI_API_KEY) throw Error('Configure the existing OpenAI API key')
const model = 'gpt-live-transcribe'
const socket = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', {
  headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
})
const events = []
const started = performance.now()
const evidence = `.gea/lab-streaming-transcription-${Date.now()}.json`
let ready = false,
  completed = false,
  ending = false,
  failure,
  maximumGap = 0
const record = (type, data = {}) => {
  const row = { elapsed_ms: Math.round(performance.now() - started), type, ...data }
  events.push(row)
  console.log(JSON.stringify(row))
}
const send = (data) => socket.send(JSON.stringify(data))
socket.on('open', () =>
  send({
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription: { model, languages: ['en'], delay },
          turn_detection: null,
          noise_reduction: null,
        },
      },
    },
  }),
)
socket.on('error', () => {
  failure = Error('Transcription WebSocket failed')
})
socket.on('close', (code) => {
  record('closed', { code })
  if (!ending) failure ||= Error('Transcription connection closed unexpectedly')
})
socket.on('message', (raw) => {
  const event = JSON.parse(raw.toString())
  if (event.type === 'error') {
    record('provider_error', { code: event.error?.code, parameter: event.error?.param })
    failure = Error('Transcription provider rejected the session or input')
  } else if (event.type === 'session.updated') {
    const accepted = event.session?.audio?.input
    if (accepted?.transcription?.model !== model || accepted?.turn_detection !== null)
      failure = Error('Provider did not accept the requested transcription settings')
    else {
      ready = true
      record('ready', { model, delay })
    }
  } else if (event.type.endsWith('input_audio_transcription.delta')) {
    record('delta', { text: event.delta })
  } else if (event.type.endsWith('input_audio_transcription.completed')) {
    record('completed', { text: event.transcript })
    completed = true
  } else if (event.type.endsWith('input_audio_transcription.failed')) {
    failure = Error('Transcription failed')
  }
})
async function until(predicate, timeout) {
  const deadline = performance.now() + timeout
  while (!predicate()) {
    if (failure) throw failure
    if (performance.now() > deadline) throw Error('Transcription probe timed out')
    await sleep(20)
  }
}
try {
  await until(() => ready, 15000)
  record('recording_started', { duration_ms: pcm.length / 48 })
  const uploadStart = performance.now()
  let previous = uploadStart
  for (let offset = 0; offset < pcm.length; offset += 1920) {
    if (failure) throw failure
    await sleep(Math.max(0, uploadStart + offset / 48 - performance.now()))
    const now = performance.now()
    maximumGap = Math.max(maximumGap, now - previous)
    previous = now
    if (maximumGap > 500) throw Error('Invalid timing: host audio scheduling stalled')
    send({
      type: 'input_audio_buffer.append',
      audio: pcm.subarray(offset, offset + 1920).toString('base64'),
    })
  }
  await sleep(Math.max(0, uploadStart + pcm.length / 48 - performance.now()))
  record('recording_finished', { maximum_input_gap_ms: Math.round(maximumGap) })
  send({ type: 'input_audio_buffer.commit' })
  await until(() => completed, 15000)
} catch (error) {
  record('failed', { message: error.message })
  process.exitCode = 1
} finally {
  ending = true
  socket.close()
  await Promise.race([new Promise((resolve) => socket.once('close', resolve)), sleep(1000)])
  socket.terminate()
  writeFileSync(
    evidence,
    JSON.stringify(
      {
        file,
        model,
        delay,
        events,
        note: 'Silent recorded-audio diagnostic; not a live acoustic interruption result.',
      },
      null,
      2,
    ),
  )
  console.log('Evidence:', evidence)
}
