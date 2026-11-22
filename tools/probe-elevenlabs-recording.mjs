#!/usr/bin/env node
// Silent provider-path isolation. This is not an acoustic interruption test.
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { parseEnv } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'

const [wavPath, mode = 'quiet'] = process.argv.slice(2)
if (!wavPath || !['quiet', 'overlap'].includes(mode)) {
  throw new Error('Usage: node tools/probe-elevenlabs-recording.mjs recording.wav [quiet|overlap]')
}
const wav = readFileSync(wavPath)
if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
  throw new Error('Expected a RIFF WAVE recording')
}
let pcm
let validFormat = false
for (let offset = 12; offset + 8 <= wav.length;) {
  const kind = wav.toString('ascii', offset, offset + 4)
  const size = wav.readUInt32LE(offset + 4)
  const data = wav.subarray(offset + 8, offset + 8 + size)
  if (data.length !== size) throw new Error('Truncated WAV chunk')
  if (kind === 'fmt ') {
    validFormat =
      size >= 16 &&
      data.readUInt16LE(0) === 1 &&
      data.readUInt16LE(2) === 1 &&
      data.readUInt32LE(4) === 16000 &&
      data.readUInt16LE(14) === 16
  }
  if (kind === 'data') pcm = data
  offset += 8 + size + (size % 2)
}
if (!validFormat || !pcm?.length || pcm.length % 2 || pcm.length > 32000 * 15) {
  throw new Error('Expected nonempty mono PCM16 / 16 kHz, at most 15 seconds')
}
const environment = { ...parseEnv(readFileSync('.env', 'utf8')), ...process.env }
const credentialLine = readFileSync(`${homedir()}/.zshrc`, 'utf8')
  .split('\n')
  .filter((line) => /^\s*(?:export\s+)?ELEVENLABS_API_KEY=/.test(line))
  .at(-1)
const key = environment.ELEVENLABS_API_KEY || parseEnv(credentialLine || '').ELEVENLABS_API_KEY
const identity = environment.ZUCK_ELEVENLABS_AGENT_ID
if (!key || !identity)
  throw new Error('Configure the authorized ElevenLabs credentials and Zuck agent ID')
const authorization = await fetch(
  `https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(identity)}`,
  {
    headers: { 'xi-api-key': key },
    signal: AbortSignal.timeout(15000),
  },
)
if (!authorization.ok) throw new Error(`Signed URL request failed: HTTP ${authorization.status}`)
const { signed_url: signedUrl } = await authorization.json()
const socket = new WebSocket(signedUrl)
const started = Date.now()
const events = []
let audioChunks = 0
let inputStarted = false
let outputRate = 16000
let simulatedPlaybackEnd = 0
let lastAudioAt = 0
let failure
let inputOffset = 0
let streaming = false
let metadata
let ending = false
let maximumInputGap = 0
const record = (type, data = {}) => {
  const event = { elapsed_ms: Date.now() - started, type, ...data }
  events.push(event)
  console.log(JSON.stringify(event))
}
const send = (data) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data))
}
socket.on('error', () => {
  failure = new Error('ElevenLabs WebSocket failed')
})
socket.on('close', (code) => {
  record('closed', { code })
  if (!ending) failure ||= new Error(`WebSocket closed unexpectedly: ${code}`)
})
socket.on('message', (raw) => {
  const message = JSON.parse(raw.toString())
  if (message.type === 'ping') {
    send({ type: 'pong', event_id: message.ping_event.event_id })
  } else if (message.type === 'conversation_initiation_metadata') {
    metadata = message.conversation_initiation_metadata_event
    if (
      metadata.user_input_audio_format !== 'pcm_16000' ||
      !/^pcm_\d+$/.test(metadata.agent_output_audio_format)
    ) {
      failure = new Error('Unexpected provider audio format')
      return
    }
    outputRate = Number(metadata.agent_output_audio_format.slice(4))
    record(message.type, {
      input: metadata.user_input_audio_format,
      output: metadata.agent_output_audio_format,
    })
  } else if (message.type === 'audio') {
    const bytes = Buffer.from(message.audio_event.audio_base_64, 'base64').length
    audioChunks++
    lastAudioAt = Date.now()
    simulatedPlaybackEnd =
      Math.max(lastAudioAt, simulatedPlaybackEnd) + (bytes / (outputRate * 2)) * 1000
  } else if (message.type === 'interruption') {
    simulatedPlaybackEnd = Date.now()
    record(message.type, { after_input: inputStarted })
  } else if (message.type === 'user_transcript') {
    record(message.type, { text: message.user_transcription_event.user_transcript })
  } else if (message.type === 'agent_response') {
    record(message.type, { text: message.agent_response_event.agent_response })
  } else if (message.type === 'client_error') {
    record(message.type)
    failure = new Error('Provider reported a client error')
  }
})
const until = async (condition, timeout, description) => {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (failure) throw failure
    if (Date.now() > deadline || Date.now() - started > 65000)
      throw new Error(`Timed out: ${description}`)
    await sleep(20)
  }
}
let clock
const emergencyClose = setTimeout(() => socket.terminate(), 70000)
try {
  await until(() => socket.readyState === WebSocket.OPEN, 10000, 'WebSocket open')
  send({ type: 'conversation_initiation_client_data' })
  await until(() => metadata, 10000, 'conversation metadata')
  // Exactly one paced source owns the input clock, including silence between clips.
  const clockStarted = performance.now()
  let sentFrames = 0
  let lastInputAt = clockStarted
  clock = setInterval(() => {
    const now = performance.now()
    maximumInputGap = Math.max(maximumInputGap, now - lastInputAt)
    const due = Math.floor((now - clockStarted) / 20) - sentFrames
    if (due <= 0) return
    if (due > 25) {
      failure = new Error('Input clock stalled over 500 ms; diagnostic invalid')
      clearInterval(clock)
      return
    }
    lastInputAt = now
    sentFrames += due
    const frame = Buffer.alloc(640 * due)
    if (streaming) {
      pcm.copy(frame, 0, inputOffset, inputOffset + frame.length)
      inputOffset += frame.length
      if (inputOffset >= pcm.length) streaming = false
    }
    send({ user_audio_chunk: frame.toString('base64') })
  }, 50)
  await until(
    () =>
      audioChunks > 0 && Date.now() > simulatedPlaybackEnd + 700 && Date.now() > lastAudioAt + 1000,
    35000,
    'protected greeting completion',
  )
  record('greeting_finished')
  if (mode === 'overlap') {
    const before = audioChunks
    send({
      type: 'user_message',
      text: 'Tell me a long story about a peaceful garden, in about eighty words.',
    })
    await until(
      () => audioChunks > before && simulatedPlaybackEnd > Date.now() + 500,
      12000,
      'story audio',
    )
    await sleep(500)
    record('story_active', {
      simulated_audio_remaining_ms: Math.round(simulatedPlaybackEnd - Date.now()),
    })
  }
  inputStarted = true
  record('recording_started', { file: wavPath, duration_ms: pcm.length / 32, mode })
  streaming = true
  await until(() => !streaming, 16000, 'recording upload')
  record('recording_finished', { maximum_input_gap_ms: Math.round(maximumInputGap) })
  await sleep(7000)
  if (failure) throw failure
} catch (error) {
  record('failure', { message: error.message })
  process.exitCode = 1
} finally {
  clearInterval(clock)
  clearTimeout(emergencyClose)
  ending = true
  socket.close(1000)
  const termination = setTimeout(() => socket.terminate(), 1000)
  await sleep(1100)
  clearTimeout(termination)
  const destination = `.gea/lab-elevenlabs-${mode}-${started}.json`
  writeFileSync(
    destination,
    JSON.stringify({ kind: 'silent-provider-isolation', wavPath, mode, events }, null, 2) + '\n',
  )
  console.log(`Evidence: ${destination}`)
}
