/** Local control plane. Audio between the boards always travels acoustically. */
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, createWriteStream } from 'node:fs'
import { parseEnv } from 'node:util'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { SerialDevice, parseKeyValues } from '../node_modules/@geastack/cli/src/device/serial.mjs'
import { resolveUsbSerialPort } from '../node_modules/@geastack/cli/src/boards/usb.mjs'
import { SpeakerBoost } from './speaker-boost.mjs'

const env = {
  ...parseEnv(readFileSync('../spark/.env', 'utf8')),
  ...parseEnv(readFileSync('.env', 'utf8')),
  ...process.env,
}
const port = Number(env.AUDIO_LAB_PORT ?? 8781)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid controller port')
const token = env.VIDEO_BRIDGE_TOKEN
if (!token || token.length < 32 || !env.OPENAI_API_KEY || !env.LEMONSLICE_API_KEY)
  throw Error('Configure lab credentials in the ignored app .env files')
const authorized = (value) =>
  typeof value === 'string' &&
  value.length === token.length &&
  timingSafeEqual(Buffer.from(value), Buffer.from(token))
const clean = (value) =>
  typeof value === 'string'
    ? [token, env.OPENAI_API_KEY, env.LEMONSLICE_API_KEY].reduce(
        (v, secret) => (secret ? v.replaceAll(secret, '[redacted]') : v),
        value,
      )
    : value
const boards = new Map(
  [
    [
      'amoled18',
      { id: 'amoled18', name: 'AMOLED 1.8', mac: '30:ED:A0:AC:90:DC', character: 'zuck' },
    ],
    [
      'amoled206',
      { id: 'amoled206', name: 'AMOLED 2.06', mac: '80:B5:4E:DA:73:88', character: 'flora' },
    ],
  ].map(([id, board]) => [
    id,
    {
      ...board,
      phase: 'offline',
      connected: false,
      pending: new Map(),
      rooms: new Map(),
      endedRooms: new Set(),
      settings: {},
      stats: {},
      events: [],
      stopping: false,
      generation: 0,
      speakerBoost: new SpeakerBoost(),
    },
  ]),
)
try {
  const saved = JSON.parse(readFileSync('.gea/lab-ended-rooms.json', 'utf8'))
  for (const [board, ids] of Object.entries(saved))
    for (const id of ids) boards.get(board)?.endedRooms.add(id)
} catch {}
let experiment = null
const trace = createWriteStream(`.gea/lab-events-${Date.now()}.jsonl`)
function event(board, type, detail = {}) {
  const row = { time: Date.now(), board: board.id, type, ...detail }
  trace.write(JSON.stringify(row) + '\n')
  if (
    ['audio-stats', 'device-state'].includes(type) ||
    (type === 'native-log' && !String(detail.message).toLowerCase().includes('error'))
  )
    return
  board.events.push(row)
  if (board.events.length > 150) board.events.shift()
}
function state() {
  return {
    experiment: experiment
      ? { state: experiment.state, topic: experiment.topic, endsAt: experiment.endsAt }
      : null,
    boards: [...boards.values()].map((b) => ({
      id: b.id,
      name: b.name,
      connected: b.connected,
      character: b.character,
      phase: b.phase,
      message: b.message,
      opening: b.opening,
      microphoneMuted: b.microphoneMuted,
      panicMuted: Boolean(b.panicMuted),
      closing: Boolean(b.closing),
      playing: b.playing,
      microphoneReady: b.character === 'flora' ? !b.opening : b.bridgeReady,
      speakerRms: b.speakerRms,
      lastVoiceMs: b.lastVoiceMs,
      queuedMs: b.queuedMs,
      playedMs: b.playedMs,
      serial: Boolean(b.serial),
      vad: b.vad,
      noise: b.noise,
      bridgeNoise: b.bridgeNoise,
      bridgeGainDb: b.bridgeGainDb,
      speakerBoostDb: b.speakerBoost.db,
      bargeIn: b.bargeIn,
      speakerHeld: b.speakerHeld,
      bargeInTriggers: b.bargeInTriggers,
      videoFps: b.videoFps,
      settings: b.settings,
      stats: b.stats,
      events: b.events,
    })),
  }
}
function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}
async function body(request) {
  let data = ''
  for await (const chunk of request) {
    data += chunk
    if (data.length > 16384) throw Error('Request too large')
  }
  return JSON.parse(data || '{}')
}
async function lemon(path, data) {
  const response = await fetch('https://lemonslice.com/api/liveai' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { 'X-API-Key': env.LEMONSLICE_API_KEY, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw Error(`Hosted API returned ${response.status}`)
  return response.json()
}
async function terminate(board) {
  if (board.terminating) return board.terminating
  board.terminating = terminateRooms(board)
  try {
    await board.terminating
  } finally {
    board.terminating = null
  }
}
async function terminateRooms(board) {
  for (const id of board.rooms.keys()) {
    await lemon(`/sessions/${id}/control`, { event: 'terminate' })
    let ended = false
    for (let i = 0; i < 12; i++) {
      const result = await lemon(`/rooms/${id}`)
      if (['COMPLETED', 'FAILED', 'TIMED_OUT'].includes(result.session_status)) {
        ended = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    if (!ended) throw Error('Hosted termination not confirmed')
    board.rooms.delete(id)
    board.endedRooms.add(id)
    if (board.endedRooms.size > 256) board.endedRooms.delete(board.endedRooms.values().next().value)
    writeFileSync(
      '.gea/lab-ended-rooms.json',
      JSON.stringify(
        Object.fromEntries([...boards.values()].map((b) => [b.id, [...b.endedRooms]])),
      ),
    )
    event(board, 'room-ended')
  }
}
async function bridgeSettings(board, patch = {}) {
  const room = [...board.rooms.values()][0]
  if (!room) throw Error('Connect Zuck before changing bridge noise suppression')
  const response = await fetch(env.VIDEO_BRIDGE_URL + '/experiment/audio', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_url: room.room_url, ...patch }),
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw Error(`Media bridge returned ${response.status}`)
  return response.json()
}
function command(board, command, fields = {}) {
  if (!board.peer || board.peer.readyState !== WebSocket.OPEN)
    return Promise.reject(Error('Board controller is offline'))
  const id = randomUUID()
  event(board, 'command', { command, ...fields })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      board.pending.delete(id)
      reject(Error('Board command timed out'))
    }, 30000)
    board.pending.set(id, { resolve, reject, timer })
    board.peer.send(JSON.stringify({ id, command, ...fields }))
  })
}
async function stop(board, panic = false) {
  board.closing = (board.closing ?? 0) + 1
  try {
    board.stopping = true
    ++board.generation
    board.phase = 'closing'
    if (board.peer)
      await command(board, panic ? 'panic' : 'stop').catch((error) =>
        event(board, 'stop-command-failed', { message: clean(error.message) }),
      )
    board.upstream?.close()
    await terminate(board)
    board.phase = board.connected ? 'idle' : 'offline'
  } finally {
    --board.closing
  }
}
async function panicAll(source) {
  clearTimeout(experiment?.timer)
  experiment = null
  event(source, 'panic')
  for (const board of boards.values()) {
    if (!board.panicMuted) board.resumeSpeaker = board.settings?.speaker ?? 100
    board.panicMuted = true
  }
  await Promise.all([...boards.values()].map((board) => stop(board, true)))
  await Promise.allSettled(
    [...boards.values()].map((board) => board.serial?.request('GEADEV AUDIO')),
  )
}
async function start(board, character) {
  if (!['zuck', 'flora'].includes(character)) throw Error('Unknown character')
  if (!board.connected) throw Error('Board controller is offline')
  if (board.closing) throw Error('Wait for session cleanup before starting again')
  board.stopping = false
  ++board.generation
  board.character = character
  board.microphoneMuted = false
  board.speakerBoost.setGain(0)
  board.bridgeSequence = 0
  board.bridgeReady = false
  board.bridgeGainDb = undefined
  const speaker = board.panicMuted ? board.resumeSpeaker : (board.settings?.speaker ?? 100)
  await command(board, 'start', { character, speaker })
  board.panicMuted = false
  await board.serial?.request('GEADEV AUDIO').catch(() => {})
}
async function speak(board, text, exact = false) {
  if (typeof text !== 'string' || !text.trim() || text.length > 4000)
    throw Error('Enter 1–4000 characters')
  const instruction = exact
    ? `Speak exactly the following words, without adding an introduction or explanation: ${text}`
    : text
  if (board.character === 'flora') {
    if (!board.upstream || board.upstream.readyState !== WebSocket.OPEN)
      throw Error('Flora is not connected')
    if (board.responseActive) board.upstream.send(JSON.stringify({ type: 'response.cancel' }))
    const personality =
      'You are Flora, a warm, grounded mindfulness companion. Speak clearly and naturally. Stay concise and ask a relevant question when appropriate.'
    board.upstream.send(
      JSON.stringify({
        type: 'response.create',
        response: { instructions: personality + '\n\n' + instruction },
      }),
    )
    event(board, 'prompt', { text, exact })
  } else {
    await bridgeSettings(board, { prompt: instruction })
    event(board, 'prompt', { text, exact })
  }
}
const allowed = new Set([
  'speaker',
  'adc_db',
  'gain',
  'aec',
  'nlp',
  'nlp_level',
  'agc',
  'agc_db',
  'agc_target',
  'ns',
  'mic',
  'quiet_ms',
  'capture',
])
async function audio(board, values) {
  if (!board.serial) throw Error('Board USB control is offline')
  for (const [key, value] of Object.entries(values)) {
    if (!allowed.has(key) || typeof value !== 'number' || !Number.isFinite(value))
      throw Error('Invalid audio setting')
    await board.serial.request(`GEADEV AUDIO ${key} ${value}`)
    if (key === 'speaker' && board.panicMuted) board.resumeSpeaker = value
    event(board, 'audio-setting', { key, value, applied: board.settings })
  }
  return board.settings
}
async function attachSerial(board) {
  const path = resolveUsbSerialPort({ serial: board.mac })
  if (!path) throw Error('Board USB not found')
  const device = await SerialDevice.open({ path, baudRate: 115200 })
  const pong = await device.command('GEADEV PING', ['GEADEV:PONG'], 5000)
  if (!pong.includes(board.mac) || !pong.includes('app=audio-lab')) {
    await device.close()
    throw Error('Flash Audio Lab firmware first')
  }
  let waiting = null
  let queue = Promise.resolve()
  const transport = {
    device,
    request(line) {
      const next = queue
        .catch(() => {})
        .then(
          () =>
            new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                waiting = null
                // The codec command may have applied despite a lost reply.
                // Discard this transport before another request can consume a
                // late acknowledgement. The regular USB attach loop recovers
                // it without rebooting or changing the board's firmware.
                if (board.serial === transport) board.serial = null
                void device.close()
                reject(Error('USB audio command timed out'))
              }, 5000)
              waiting = { resolve, reject, timer, capture: line.startsWith('GEADEV AUDIOCAPTURE ') }
              device.writeLine(line).catch((error) => {
                clearTimeout(timer)
                waiting = null
                reject(error)
              })
            }),
        )
      queue = next
      return next
    },
  }
  board.serial = transport
  void (async () => {
    try {
      while (!device.closed) {
        const line = await device.readLine(500)
        if (!line) continue
        if (line.includes('GEADEV:AUDIOCAPTURE ')) {
          if (waiting?.capture) {
            clearTimeout(waiting.timer)
            const frame = line.slice(line.indexOf('GEADEV:AUDIOCAPTURE '))
            if (frame.startsWith('GEADEV:AUDIOCAPTURE OK ')) waiting.resolve(parseKeyValues(frame))
            else waiting.reject(Error('Firmware capture is unavailable or still running'))
            waiting = null
          }
        } else if (line.includes('GEADEV:AUDIO ')) {
          const frame = line.slice(line.indexOf('GEADEV:AUDIO '))
          const settings = parseKeyValues(frame)
          board.settings = Object.fromEntries(
            Object.entries(settings).map(([key, value]) => [key, Number(value)]),
          )
          if (waiting && !waiting.capture) {
            clearTimeout(waiting.timer)
            if (frame.startsWith('GEADEV:AUDIO OK')) waiting.resolve(board.settings)
            else waiting.reject(Error('Firmware rejected audio setting'))
            waiting = null
          }
        } else if (
          line.includes('[Amuse]') ||
          line.includes('[Bridge]') ||
          line.includes('gea::host::ws') ||
          /Guru Meditation|panic|Backtrace|assert failed|watchdog|Brownout/.test(line)
        ) {
          event(board, 'native-log', {
            message: clean(line).replace(/(?:https?|wss?):\/\/\S+/g, '[URL]'),
          })
        } else if (line.includes('gea_aec: raw_rms=')) {
          board.stats = Object.fromEntries(
            Object.entries(parseKeyValues(line.slice(line.indexOf('gea_aec: ')))).map(
              ([key, value]) => [key, Number(value)],
            ),
          )
          event(board, 'audio-stats', { stats: board.stats })
        }
      }
    } catch {
      event(board, 'usb-offline')
    } finally {
      if (board.serial === transport) board.serial = null
      await device.close()
    }
  })()
  await transport.request('GEADEV AUDIO')
}
function waveHeader(bytes, channels = 1, sampleRate = 24000) {
  const h = Buffer.alloc(44)
  h.write('RIFF')
  h.writeUInt32LE(bytes + 36, 4)
  h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(channels, 22)
  h.writeUInt32LE(sampleRate, 24)
  h.writeUInt32LE(sampleRate * channels * 2, 28)
  h.writeUInt16LE(channels * 2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(bytes, 40)
  return h
}
function recording(board) {
  const prefix = `.gea/lab-${board.id}-${Date.now()}`
  const events = createWriteStream(prefix + '-events.jsonl')
  const files = Object.fromEntries(
    ['microphone', 'speaker-source', 'speaker'].map((name) => {
      const path = prefix + '-' + name + '.wav',
        file = createWriteStream(path)
      file.write(waveHeader(0))
      return [name, { path, file, bytes: 0 }]
    }),
  )
  let closed = false
  return {
    record(stream, data) {
      if (closed) return
      const time = Date.now()
      if (files[stream]) {
        const pcm = Buffer.from(data, 'base64'),
          target = files[stream]
        events.write(
          JSON.stringify({ time, stream, offset: target.bytes, bytes: pcm.length }) + '\n',
        )
        target.bytes += pcm.length
        target.file.write(pcm)
      } else events.write(JSON.stringify({ time, stream, data }) + '\n')
    },
    close() {
      if (closed) return
      closed = true
      events.end()
      for (const target of Object.values(files))
        target.file.end(() => {
          // Only patch the 44-byte header after the stream has finished.
          import('node:fs').then(({ openSync, writeSync, closeSync }) => {
            const fd = openSync(target.path, 'r+')
            writeSync(fd, waveHeader(target.bytes), 0, 44, 0)
            closeSync(fd)
          })
        })
      event(board, 'recording-saved', { prefix })
    },
  }
}
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost'),
      path = url.pathname
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)
    const bearer = request.headers.authorization?.slice(7)
    const authenticated = authorized(bearer)
    if (path.startsWith('/device/')) {
      if (!authenticated) return json(response, 401, { error: 'Unauthorized' })
      const [, , id, resource, roomId, action] = path.split('/'),
        board = boards.get(id)
      if (!board || resource !== 'rooms') throw Error('Unknown device request')
      if (request.method === 'POST' && !roomId) {
        const generation = board.generation
        const room = await lemon('/rooms', { agent_id: env.ZUCK_LEMONSLICE_AGENT_ID })
        board.rooms.set(room.session_id, room)
        if (board.stopping || generation !== board.generation) {
          await terminate(board)
          throw Error('Creation cancelled by Stop')
        }
        return json(response, 200, room)
      }
      if (board.endedRooms.has(roomId))
        return json(response, 200, action === 'stop' ? {} : { session_status: 'COMPLETED' })
      if (!board.rooms.has(roomId)) return json(response, 404, { error: 'Unknown owned room' })
      if (action === 'stop' && request.method === 'POST') {
        await terminate(board)
        return json(response, 200, {})
      }
      return json(response, 200, await lemon(`/rooms/${roomId}`))
    }
    if (!local && !authenticated)
      return json(response, 403, { error: 'Open the dashboard on this computer' })
    if (request.method === 'GET' && path === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      return response.end(readFileSync(new URL('./audio-lab.html', import.meta.url)))
    }
    if (request.method === 'GET' && path === '/api/state') return json(response, 200, state())
    if (request.method !== 'POST') return json(response, 404, { error: 'Not found' })
    if (!authenticated && request.headers.origin !== 'http://' + request.headers.host)
      return json(response, 403, { error: 'Invalid origin' })
    const data = await body(request)
    if (path === '/api/panic') {
      await panicAll(boards.get('amoled18'))
      return json(response, 200, state())
    }
    if (path === '/api/stop-all') {
      clearTimeout(experiment?.timer)
      experiment = null
      await Promise.all([...boards.values()].map((board) => stop(board)))
      return json(response, 200, state())
    }
    if (path === '/api/natural') {
      if (experiment) throw Error('Stop the current experiment first')
      const seconds = Number(data.seconds ?? 90)
      if (!Number.isInteger(seconds) || seconds < 10 || seconds > 600)
        throw Error('Duration must be 10–600 seconds')
      const marker = {
        state: 'starting',
        topic: String(data.topic || 'What makes a useful assistant?'),
        endsAt: Date.now() + seconds * 1000,
      }
      experiment = marker
      try {
        await Promise.all(
          [...boards.values()].map((b) => start(b, b.id === 'amoled18' ? 'zuck' : 'flora')),
        )
        const until = Date.now() + 60000
        while (Date.now() < until && experiment === marker) {
          const failed = [...boards.values()].find((b) =>
            ['error', 'cleanup', 'offline'].includes(b.phase),
          )
          if (failed) throw Error(`${failed.name}: ${failed.message || failed.phase}`)
          const ready = [...boards.values()].every(
            (b) =>
              ['connected', 'listening', 'speaking', 'thinking'].includes(b.phase) && !b.opening,
          )
          let zuckReady = false
          try {
            zuckReady = (await bridgeSettings(boards.get('amoled18'))).microphone_ready
          } catch {}
          if (ready && zuckReady) break
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
        if (experiment !== marker) throw Error('Experiment cancelled')
        if (Date.now() >= until) throw Error('Both microphones did not become ready')
        await speak(
          boards.get('amoled206'),
          `You are chatting with Zuck, another voice nearby. Start a natural conversation about: ${marker.topic}. Ask Zuck one short question. After this, listen and respond naturally to what you hear.`,
          false,
        )
        marker.state = 'running'
        marker.endsAt = Date.now() + seconds * 1000
        marker.timer = setTimeout(() => {
          experiment = null
          void Promise.all([...boards.values()].map((board) => stop(board))).catch((error) =>
            console.error(clean(error.message)),
          )
        }, seconds * 1000)
      } catch (error) {
        if (experiment === marker) experiment = null
        await Promise.allSettled([...boards.values()].map((board) => stop(board)))
        throw error
      }
      return json(response, 200, state())
    }
    const match =
      /^\/api\/board\/(amoled18|amoled206)\/(start|stop|say|audio|capture|noise|gain|speaker-boost|vad|video|microphone|barge-in)$/.exec(
        path,
      )
    if (!match) return json(response, 404, { error: 'Not found' })
    const board = boards.get(match[1]),
      action = match[2]
    if (action === 'start') await start(board, data.character)
    else if (action === 'stop') await stop(board)
    else if (action === 'say') await speak(board, data.text, Boolean(data.exact))
    else if (action === 'audio') await audio(board, data)
    else if (action === 'capture') {
      if (!board.serial || [...boards.values()].some((b) => b.phase !== 'idle' || !b.panicMuted))
        throw Error('Panic and stop both boards before exporting raw capture')
      const chunks = []
      let metadata,
        offset = 0
      do {
        const row = await board.serial.request(`GEADEV AUDIOCAPTURE ${offset}`)
        const frames = Number(row.frames),
          total = Number(row.total)
        if (
          Number(row.offset) !== offset ||
          !Number.isInteger(frames) ||
          frames < 0 ||
          frames > 128 ||
          !Number.isInteger(total) ||
          total < 1 ||
          total > 128000 ||
          offset + frames > total ||
          !/^[0-9a-f]+$/.test(row.data ?? '') ||
          row.data.length !== frames * 12 ||
          !frames
        )
          throw Error('Invalid raw capture chunk')
        if (
          metadata &&
          (row.started_us !== metadata.started_us ||
            row.total !== metadata.total ||
            row.drops !== metadata.drops)
        )
          throw Error('Raw capture changed during export')
        metadata ??= row
        chunks.push(Buffer.from(row.data, 'hex'))
        offset += frames
      } while (offset < Number(metadata.total))
      const pcm = Buffer.concat(chunks),
        prefix = `.gea/lab-raw-${board.id}-${Date.now()}`
      const info = { ...metadata }
      delete info.data
      writeFileSync(prefix + '.wav', Buffer.concat([waveHeader(pcm.length, 3, 16000), pcm]))
      writeFileSync(
        prefix + '.json',
        JSON.stringify(
          { ...info, frames: offset, channels: ['mic1', 'mic2', 'reference'], sampleRate: 16000 },
          null,
          2,
        ),
      )
      event(board, 'raw-capture-saved', { prefix, frames: offset, drops: Number(metadata.drops) })
      return json(response, 200, { prefix, frames: offset, drops: Number(metadata.drops) })
    } else if (action === 'microphone') {
      if (board.character !== 'flora' || typeof data.enabled !== 'boolean')
        throw Error('Microphone mute currently applies to Flora')
      await command(board, 'microphone', { enabled: data.enabled })
      board.microphoneMuted = !data.enabled
    } else if (action === 'barge-in') {
      if (board.character !== 'zuck' || typeof data.enabled !== 'boolean')
        throw Error('Local speech hold currently applies to Zuck')
      await bridgeSettings(board, { barge_in: data.enabled })
      event(board, 'barge-in-setting', { enabled: data.enabled })
    } else if (action === 'speaker-boost') {
      if (board.character !== 'flora') throw Error('Speaker boost currently applies to Flora')
      board.speakerBoost.setGain(data.db)
      event(board, 'speaker-boost-setting', { db: board.speakerBoost.db })
    } else if (action === 'gain') {
      if (
        board.character !== 'zuck' ||
        typeof data.db !== 'number' ||
        !Number.isFinite(data.db) ||
        data.db < 0 ||
        data.db > 12
      )
        throw Error('Zuck microphone boost must be 0–12 dB')
      const accepted = await bridgeSettings(board, { microphone_gain_db: data.db })
      board.bridgeGainDb = accepted.microphone_gain_db
      event(board, 'bridge-gain-setting', { db: board.bridgeGainDb })
    } else if (action === 'video') {
      if (board.character !== 'zuck') throw Error('Video rate applies to Zuck')
      await bridgeSettings(board, { video_fps: data.fps })
    } else if (action === 'noise') {
      if (board.character === 'zuck') await bridgeSettings(board, { noise_level: data.level })
      else {
        if (!board.upstream || board.upstream.readyState !== WebSocket.OPEN)
          throw Error('Connect Flora first')
        if (![null, 'near_field', 'far_field'].includes(data.mode))
          throw Error('Invalid noise reduction mode')
        board.upstream.send(
          JSON.stringify({
            type: 'session.update',
            session: {
              type: 'realtime',
              audio: { input: { noise_reduction: data.mode ? { type: data.mode } : null } },
            },
          }),
        )
      }
    } else if (action === 'vad') {
      if (board.character !== 'flora' || !board.upstream)
        throw Error('Live VAD tuning currently applies to Flora')
      const threshold = Number(data.threshold),
        silence = Number(data.silence_duration_ms)
      if (
        !Number.isFinite(threshold) ||
        threshold < 0 ||
        threshold > 1 ||
        !Number.isInteger(silence) ||
        silence < 100 ||
        silence > 2000
      )
        throw Error('Invalid VAD settings')
      board.upstream.send(
        JSON.stringify({
          type: 'session.update',
          session: {
            type: 'realtime',
            audio: {
              input: {
                turn_detection: {
                  type: 'server_vad',
                  threshold,
                  silence_duration_ms: silence,
                  prefix_padding_ms: 300,
                  create_response: true,
                  interrupt_response: true,
                },
              },
            },
          },
        }),
      )
    }
    json(response, 200, state())
  } catch (error) {
    json(response, 400, { error: clean(error.message) })
  }
})
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  handleProtocols: () => 'realtime',
})
server.on('upgrade', (request, socket, head) => {
  const path = new URL(request.url, 'http://localhost').pathname
  if (path !== '/device' && !/^\/realtime\/(amoled18|amoled206)$/.test(path)) {
    socket.destroy()
    return
  }
  if (
    path !== '/device' &&
    !request.headers['sec-websocket-protocol']
      ?.split(',')
      .some((p) => authorized(p.trim().replace(/^openai-insecure-api-key\./, '')))
  ) {
    socket.destroy()
    return
  }
  wss.handleUpgrade(request, socket, head, (peer) => {
    if (path === '/device') {
      let board = null
      const deadline = setTimeout(() => peer.close(), 5000)
      peer.on('message', (raw) => {
        try {
          const data = JSON.parse(raw)
          if (!board) {
            if (data.type !== 'hello' || !authorized(data.token) || !boards.has(data.board)) {
              peer.close()
              return
            }
            board = boards.get(data.board)
            clearTimeout(deadline)
            if (board.peer && board.peer !== peer) board.peer.close()
            board.peer = peer
            board.connected = true
            board.stopping = false
            event(board, 'device-online')
            return
          }
          if (data.type === 'state') {
            const previous = `${board.phase}/${board.playing}/${board.opening}`
            for (const key of [
              'phase',
              'character',
              'message',
              'opening',
              'playing',
              'queuedMs',
              'playedMs',
            ])
              board[key] = clean(data[key])
            if (previous !== `${board.phase}/${board.playing}/${board.opening}` || board.playing)
              event(board, 'device-state', {
                phase: board.phase,
                opening: board.opening,
                playing: board.playing,
                queuedMs: board.queuedMs,
                playedMs: board.playedMs,
              })
          } else if (data.type === 'panic') {
            void panicAll(board).catch((error) =>
              event(board, 'panic-cleanup-failed', { message: clean(error.message) }),
            )
          } else if (data.type === 'ack') {
            const pending = board.pending.get(data.id)
            if (pending) {
              clearTimeout(pending.timer)
              board.pending.delete(data.id)
              if (data.ok) pending.resolve()
              else pending.reject(Error(clean(data.error)))
            }
          }
        } catch {
          peer.close()
        }
      })
      peer.on('close', () => {
        clearTimeout(deadline)
        if (board?.peer !== peer) return
        board.connected = false
        board.peer = null
        board.phase = 'offline'
        board.upstream?.close()
        for (const p of board.pending.values()) {
          clearTimeout(p.timer)
          p.reject(Error('Board disconnected'))
        }
        board.pending.clear()
        event(board, 'device-offline')
        void terminate(board).catch(() => event(board, 'cleanup-failed'))
      })
      peer.on('error', () => {})
    } else {
      const board = boards.get(path.split('/')[2]),
        record = recording(board)
      board.upstream?.close()
      const upstream = new WebSocket('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1', {
        headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY },
      })
      board.upstream = upstream
      const queued = []
      peer.on('message', (raw) => {
        try {
          const data = JSON.parse(raw)
          if (data.type === 'input_audio_buffer.append') record.record('microphone', data.audio)
          if (data.type === 'session.update' && data.session?.audio?.input) {
            data.session.audio.input.transcription = {
              model: 'gpt-4o-mini-transcribe',
              language: 'en',
            }
          }
          const message = JSON.stringify(data)
          if (upstream.readyState === WebSocket.OPEN) upstream.send(message)
          else if (queued.length < 32) queued.push(message)
          else peer.close()
        } catch {
          peer.close()
        }
      })
      upstream.on('open', () => {
        for (const message of queued) upstream.send(message)
        queued.length = 0
        event(board, 'realtime-connected')
      })
      upstream.on('message', (raw) => {
        let data
        let outbound = raw.toString()
        try {
          data = JSON.parse(raw)
        } catch {
          peer.close()
          return
        }
        if (data.type === 'response.output_audio.delta') {
          record.record('speaker-source', data.delta)
          data.delta = board.speakerBoost
            .process(Buffer.from(data.delta, 'base64'))
            .toString('base64')
          record.record('speaker', data.delta)
          outbound = JSON.stringify(data)
        } else if (data.type === 'response.created') board.responseActive = true
        else if (data.type === 'response.done') board.responseActive = false
        if (
          data.type.includes('speech_') ||
          data.type.includes('transcription.completed') ||
          data.type.includes('audio_transcript.done') ||
          ['response.created', 'response.done', 'session.updated', 'error'].includes(data.type)
        ) {
          const detail = {
            event: data.type,
            transcript: clean(data.transcript),
            response: data.response?.id,
            status: data.response?.status,
            code: data.error?.code,
          }
          if (data.type === 'session.updated') {
            board.vad = data.session?.audio?.input?.turn_detection
            board.noise = data.session?.audio?.input?.noise_reduction
            detail.vad = board.vad
            detail.noise = board.noise
          }
          record.record('provider', detail)
          event(board, 'provider', detail)
        }
        if (peer.readyState === WebSocket.OPEN) peer.send(outbound)
      })
      const close = () => {
        record.close()
        upstream.close()
        peer.close()
        if (board.upstream === upstream) board.upstream = null
      }
      upstream.on('close', close)
      peer.on('close', close)
      upstream.on('error', () => {
        event(board, 'realtime-error')
        close()
      })
      peer.on('error', close)
    }
  })
})
setInterval(() => {
  for (const board of boards.values()) {
    if (board.character !== 'zuck' || !board.rooms.size || board.bridgePolling) continue
    board.bridgePolling = true
    void bridgeSettings(board)
      .then((result) => {
        board.bridgeReady = result.microphone_ready
        board.speakerRms = result.speaker_rms
        board.lastVoiceMs = result.last_voice_ms
        board.bridgeNoise = result.noise_level
        board.bridgeGainDb = result.microphone_gain_db
        board.bargeIn = result.barge_in
        board.speakerHeld = result.speaker_held
        board.bargeInTriggers = result.barge_in_triggers
        board.videoFps = result.video_fps
        for (const row of result.events ?? []) {
          if (row.sequence <= (board.bridgeSequence ?? 0)) continue
          board.bridgeSequence = row.sequence
          const m = row.message
          event(board, 'provider', {
            event: m.event ?? m.type,
            transcript: clean(m.transcription ?? m.text ?? m.transcript ?? m.message),
            providerTime: row.time,
          })
        }
      })
      .catch(() => {})
      .finally(() => {
        board.bridgePolling = false
      })
  }
}, 1000).unref()
server.listen(port, '0.0.0.0', () => console.log(`Audio Lab: http://127.0.0.1:${port}`))
async function ensureSerial(board) {
  if (
    env.AUDIO_LAB_DISABLE_USB === '1' ||
    !board.connected ||
    board.serial ||
    board.attaching ||
    shuttingDown
  )
    return
  board.attaching = true
  try {
    await attachSerial(board)
  } catch (error) {
    if (board.lastUsbError !== error.message)
      event(board, 'usb-unavailable', { message: clean(error.message) })
    board.lastUsbError = error.message
  } finally {
    board.attaching = false
  }
}
setInterval(() => {
  for (const board of boards.values()) void ensureSerial(board)
}, 10000).unref()
setTimeout(() => {
  for (const board of boards.values()) void ensureSerial(board)
}, 0)
let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  clearTimeout(experiment?.timer)
  experiment = null
  await Promise.allSettled([...boards.values()].map((board) => stop(board)))
  for (const board of boards.values()) {
    await board.serial?.device.close()
    board.peer?.close()
  }
  trace.end()
  server.close()
  wss.close()
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
