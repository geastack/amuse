/** Manual USB check: bounded startup, then 15 seconds of live avatar playback. */
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseStatus } from '../src/services/types.ts'

interface SerialConnection {
  command(line: string, prefixes: string[], timeoutMs: number): Promise<string>
  writeLine(line: string): Promise<void>
  readLine(timeoutMs: number): Promise<string | null>
  close(): Promise<void>
}

interface SerialModule {
  SerialDevice: {
    open(options: { path: string; baudRate: number }): Promise<SerialConnection>
  }
}

const key = process.env.LEMONSLICE_API_KEY

if (!key) {
  throw new Error('Load LEMONSLICE_API_KEY from the ignored .env file.')
}

// Use the workspace CLI's USB transport without adding application dependencies.
const serialModuleUrl = new URL('../../cli/src/device/serial.mjs', import.meta.url).href
const { SerialDevice } = (await import(serialModuleUrl)) as SerialModule
const usbModuleUrl = new URL('../../cli/src/boards/usb.mjs', import.meta.url).href
const { resolveUsbSerialPort } = (await import(usbModuleUrl)) as {
  resolveUsbSerialPort(board: { serial: string }): string
}
const boardArgument = process.argv.find((argument) => argument.startsWith('--board='))
const board = boardArgument?.slice('--board='.length) ?? 'amoled-18'

if (board !== 'amoled' && board !== 'amoled-18') {
  throw new Error('Use --board=amoled for AMOLED 2.06 or --board=amoled-18 for AMOLED 1.8.')
}

const serial = board === 'amoled' ? '80:B5:4E:DA:73:88' : '30:ED:A0:AC:90:DC'
const screenWidth = board === 'amoled' ? 410 : 368
const screenHeight = board === 'amoled' ? 502 : 448
const toggleTap = `GEADEV TAP ${screenWidth / 2} ${screenHeight - 51}`
const port = resolveUsbSerialPort({ serial })

if (!port) {
  throw new Error(`Board ${board} (${serial}) is not connected.`)
}

let device = await SerialDevice.open({ path: port, baudRate: 115200 })
const rooms = new Set<string>()
let awaitingOwnedRoom = false
let currentRoom = ''
let externalConversation = false
const finished = new Set<string>()
const cleanupErrors: string[] = []
let crashed = false
let watchdog = false
let phase = ''
let started = Date.now()
let connected = false
let receivedAudio = false
let receivedVideo = false
let sentMicrophone = false
let observingLiveMedia = true
let decodedVideoFrames = 0
let audioQueueDrops = 0
let profiling = false
let capturedVideoFrames = 0
const captureVideo = process.argv.includes('--capture-video')
const checkLoading = process.argv.includes('--check-loading')
const regularReplyOverlap = process.argv.includes('--regular-reply-overlap')
const regularReply = regularReplyOverlap || process.argv.includes('--regular-reply')
const acousticOverlap = process.argv.includes('--acoustic-overlap') || regularReplyOverlap
let welcomeFinished = false
let welcomeQuietFrames = 0
let primerStartedAt = 0
let regularReplyText = false
let primerTranscribed = false
let regularReplyStartedAt = 0
let overlapTimer: ReturnType<typeof setTimeout> | undefined
let calibrationTimer: ReturnType<typeof setTimeout> | undefined
let overlapPlayer: ReturnType<typeof spawn> | undefined
let overlapScheduled = false
let overlapStartedAt = 0
let calibrationStartedAt = 0
let overlapTranscription = false
let repeatTranscription = false
const volumeArgument = process.argv.find((argument) => argument.startsWith('--fixture-volume='))
const fixtureVolume = volumeArgument ? Number(volumeArgument.slice('--fixture-volume='.length)) : 1
const interruptionArgument = process.argv.find((argument) =>
  argument.startsWith('--interruption-fixture='),
)
const interruptionFixture =
  interruptionArgument?.slice('--interruption-fixture='.length) ?? 'barge-in.wav'
const primerArgument = process.argv.find((argument) => argument.startsWith('--primer-fixture='))
const primerFixture =
  primerArgument?.slice('--primer-fixture='.length) ??
  (regularReplyOverlap ? 'story-request.wav' : 'barge-in.wav')

if (!['story-request.wav', 'barge-in.wav', 'two-plus-two.wav'].includes(primerFixture)) {
  throw new Error('Use --primer-fixture=story-request.wav, barge-in.wav or two-plus-two.wav.')
}

const overlapDelayArgument = process.argv.find((argument) =>
  argument.startsWith('--overlap-delay-ms='),
)
const overlapDelayMs = overlapDelayArgument
  ? Number(overlapDelayArgument.slice('--overlap-delay-ms='.length))
  : 1500

if (!Number.isInteger(overlapDelayMs) || overlapDelayMs < 0 || overlapDelayMs > 5000) {
  throw new Error('Use --overlap-delay-ms=0 through 5000.')
}

if (!['barge-in.wav', 'two-plus-two.wav'].includes(interruptionFixture)) {
  throw new Error('Use --interruption-fixture=barge-in.wav or two-plus-two.wav.')
}

if (!Number.isFinite(fixtureVolume) || fixtureVolume <= 0 || fixtureVolume > 1) {
  throw new Error('Use --fixture-volume greater than 0 and at most 1.')
}

const cyclesArgument = process.argv.find((argument) => argument.startsWith('--cycles='))
const cycles = cyclesArgument ? Number(cyclesArgument.slice('--cycles='.length)) : 1
const playbackArgument = process.argv.find((argument) => argument.startsWith('--playback-ms='))
const playbackMs = playbackArgument
  ? Number(playbackArgument.slice('--playback-ms='.length))
  : 15000

if (!Number.isInteger(playbackMs) || playbackMs < 250 || playbackMs > 15000) {
  throw new Error('Use --playback-ms=250 through --playback-ms=15000.')
}

if (!Number.isInteger(cycles) || cycles < 1 || cycles > 5) {
  throw new Error('Use --cycles=1 through --cycles=5.')
}

if (acousticOverlap && (cycles !== 1 || process.argv.includes('--unmonitored'))) {
  throw new Error('Acoustic overlap requires one monitored cycle.')
}

const loadingPositions = new Map<number, Set<number>>()

function observeLine(line: string): void {
  console.info(`${Date.now() - started}ms ${line}`)
  if (regularReply && !externalConversation) {
    // A pause in greeting audio is not completion. The bridge confirms that
    // the protected opening has played before any story fixture can start.
    if (line.includes('Opening finished;')) {
      welcomeFinished = true
    }

    const reference = /ref_rms=(\d+)/.exec(line)

    if (primerStartedAt && line.includes('Avatar event user_transcription')) {
      primerTranscribed = true
    }

    if (primerTranscribed && line.includes('Avatar event agent_transcription')) {
      regularReplyText = true
    }

    if (reference) {
      const rms = Number(reference[1])

      if (!primerStartedAt) {
        // The ES7210's analog reference has an ADC noise floor even when the
        // speaker is silent; requiring digital zero never starts this fixture.
        welcomeQuietFrames = welcomeFinished && rms < 10 ? welcomeQuietFrames + 1 : 0
        if (welcomeQuietFrames >= 2) {
          primerStartedAt = Date.now()
          console.info('Welcome finished; requesting a reply:', Date.now() - started, 'ms')
          overlapPlayer = spawn(
            '/usr/bin/afplay',
            [
              '-v',
              String(fixtureVolume),
              fileURLToPath(new URL(`./${primerFixture}`, import.meta.url)),
            ],
            { stdio: 'ignore' },
          )
          overlapPlayer.on('error', (error) => cleanupErrors.push(error.message))
        }
      } else if (regularReplyText && rms > 100 && !regularReplyStartedAt) {
        regularReplyStartedAt = Date.now()
        console.info('Regular reply started:', Date.now() - started, 'ms')
        if (regularReplyOverlap) {
          overlapTimer = setTimeout(() => {
            overlapStartedAt = Date.now()
            console.info(
              'Regular reply interruption fixture started:',
              Date.now() - started,
              'ms wall=',
              Date.now(),
            )
            overlapPlayer = spawn(
              '/usr/bin/afplay',
              [
                '-v',
                String(fixtureVolume),
                fileURLToPath(new URL(`./${interruptionFixture}`, import.meta.url)),
              ],
              { stdio: 'ignore' },
            )
            overlapPlayer.on('error', (error) => cleanupErrors.push(error.message))
          }, overlapDelayMs)
        }
      }
    }
  }

  if (
    acousticOverlap &&
    !regularReplyOverlap &&
    !overlapScheduled &&
    /gea_pcm: native receive packets=\d+/.test(line)
  ) {
    overlapScheduled = true
    overlapTimer = setTimeout(() => {
      console.info('Acoustic overlap fixture started:', Date.now() - started, 'ms')
      overlapStartedAt = Date.now()
      overlapPlayer = spawn(
        '/usr/bin/afplay',
        ['-v', String(fixtureVolume), fileURLToPath(new URL('./barge-in.wav', import.meta.url))],
        { stdio: 'ignore' },
      )
      overlapPlayer.on('error', (error) => cleanupErrors.push(error.message))
      calibrationTimer = setTimeout(() => {
        console.info('Second acoustic fixture started:', Date.now() - started, 'ms')
        calibrationStartedAt = Date.now()
        overlapPlayer = spawn(
          '/usr/bin/afplay',
          ['-v', String(fixtureVolume), fileURLToPath(new URL('./barge-in.wav', import.meta.url))],
          { stdio: 'ignore' },
        )
        overlapPlayer.on('error', (error) => cleanupErrors.push(error.message))
      }, 7000)
    }, 2000)
  }

  if (acousticOverlap && line.includes('Avatar event user_transcription')) {
    if (overlapStartedAt && !calibrationStartedAt) {
      overlapTranscription = true
    } else if (calibrationStartedAt) {
      repeatTranscription = true
    }
  }

  const dot = /GEADEV:NODE class=dot id=(\d+).*transform=[^,]+,(-?\d+),/.exec(line)

  if (dot) {
    const id = Number(dot[1])
    const positions = loadingPositions.get(id) ?? new Set<number>()

    positions.add(Number(dot[2]))
    loadingPositions.set(id, positions)
  }

  const captured = /GEADEV:VP8CAPTURE END frames=(\d+)/.exec(line)

  if (captured) {
    capturedVideoFrames = Number(captured[1])
  }

  if (line.includes('GEADEV:ERR VP8CAPTURE')) {
    cleanupErrors.push(line)
  }

  const room = /Room created; joining ([a-zA-Z0-9-]+)/.exec(line)
  const state =
    /\[(?:Amuse|Lemon Slice)\] (connecting|connected|closing|cleanup|idle|error)\b/.exec(line)

  if (room) {
    currentRoom = room[1]
    if (awaitingOwnedRoom) {
      rooms.add(currentRoom)
      awaitingOwnedRoom = false
    } else if (!rooms.has(currentRoom)) {
      externalConversation = true
      console.error('Another conversation started during the diagnostic; leaving it untouched.')
    }
  }

  if (state) {
    phase = state[1]
    connected ||= phase === 'connected'
  }

  // Cleanup can unblock a starved decoder. A frame decoded after Stop is
  // not evidence that the live conversation displayed any video.
  if (observingLiveMedia) {
    receivedAudio ||=
      line.includes('first decoded audio:') || /gea_pcm: native receive packets=\d+/.test(line)
    receivedVideo ||=
      /(?:VP8|H264) decode\+RGB565=\d+ us \d+x\d+/.test(line) || /gea_mjpeg: decoded=\d+/.test(line)
    const sent =
      /duplex .*mic_sent=(\d+)/.exec(line) ?? /gea_pcm: native capture packets=(\d+)/.exec(line)

    sentMicrophone ||= sent !== null && Number(sent[1]) > 0
    const frames =
      /(?:VP8|H264) decode\+RGB565=.* frames=(\d+)/.exec(line) ??
      /gea_mjpeg: decoded=(\d+)/.exec(line)

    if (frames) {
      decodedVideoFrames = Math.max(decodedVideoFrames, Number(frames[1]))
    }
  }

  const drops = /audio_queue_drops=(\d+)/.exec(line)

  if (drops) {
    audioQueueDrops = Math.max(audioQueueDrops, Number(drops[1]))
  }

  if (/Guru Meditation|Rebooting|ESP-ROM:|Brownout|abort\(\) was called/.test(line)) {
    crashed = true
  }

  if (/Task watchdog got triggered|frame watchdog:/.test(line)) {
    watchdog = true
  }
}

async function readFor(milliseconds: number): Promise<void> {
  const until = Date.now() + milliseconds

  while (Date.now() < until) {
    const line = await device.readLine(Math.min(150, until - Date.now()))

    if (line) {
      observeLine(line)
    }
  }
}

async function command(line: string, prefixes: string[], timeoutMs: number): Promise<string> {
  await device.writeLine(line)
  const until = Date.now() + timeoutMs

  while (Date.now() < until) {
    const received = await device.readLine(until - Date.now())

    if (!received) {
      continue
    }

    // SerialDevice.command discards unrelated lines while awaiting a reply.
    // Preserve lifecycle/media evidence even when it arrives during sampling.
    observeLine(received)
    const offset = received.indexOf('GEADEV:')
    const frame = offset < 0 ? received : received.slice(offset)

    if (frame.startsWith('GEADEV:ERR')) {
      throw new Error(frame)
    }

    if (prefixes.some((prefix) => frame.startsWith(prefix))) {
      return frame
    }
  }

  throw new Error(`Timed out awaiting ${line}`)
}

async function terminateRooms(): Promise<void> {
  for (const id of rooms) {
    if (finished.has(id)) {
      continue
    }

    const headers = { 'X-API-Key': key!, 'Content-Type': 'application/json' }
    const base = 'https://lemonslice.com/api/liveai'
    const response = await fetch(`${base}/sessions/${id}/control`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ event: 'terminate' }),
      signal: AbortSignal.timeout(8000),
    })

    console.info('Terminate diagnostic room:', id, response.status)
    for (let attempt = 0; attempt < 8; attempt++) {
      const check = await fetch(`${base}/rooms/${id}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      })

      if (!check.ok) {
        throw new Error(`Room status HTTP ${check.status}: ${id}`)
      }

      const { session_status: status } = parseStatus(await check.json())

      if (['COMPLETED', 'FAILED', 'TIMED_OUT'].includes(status)) {
        finished.add(id)
        console.info('Diagnostic room:', id, status)
        break
      }

      await delay(500)
    }

    if (!finished.has(id)) {
      throw new Error(`Diagnostic room termination unconfirmed: ${id}`)
    }
  }
}

try {
  let pong = await command('GEADEV PING', ['GEADEV:PONG'], 5000)
  const readyDeadline = Date.now() + 12000

  while (pong.includes('ip=0.0.0.0') && Date.now() < readyDeadline) {
    await delay(500)
    pong = await command('GEADEV PING', ['GEADEV:PONG'], 5000)
  }

  if (!pong.includes(serial) || !/(?:app=amuse|app=lemonslice-agent)\b/.test(pong)) {
    throw new Error(`Unexpected board/application: ${pong}`)
  }

  if (pong.includes('ip=0.0.0.0')) {
    throw new Error('Board Wi-Fi is not ready.')
  }

  console.info(pong)
  console.info(await command('GEADEV MEM', ['GEADEV:MEM'], 5000))
  console.info(await command('GEADEV NODE avatar-video', ['GEADEV:NODE'], 5000))
  if (process.argv.includes('--profile-video')) {
    console.info(await command('GEADEV VP8PROFILE ON', ['GEADEV:VP8PROFILE'], 5000))
    profiling = true
  }

  if (captureVideo) {
    console.info(await command('GEADEV VP8CAPTURE START', ['GEADEV:VP8CAPTURE READY'], 5000))
  }

  if (process.argv.includes('--browse-next')) {
    console.info(await command('GEADEV DRAG 300 180 68 180 12 16', ['GEADEV:OK DRAG'], 5000))
    await readFor(500)
  }

  for (let cycle = 1; cycle <= cycles; cycle++) {
    console.info('Starting lifecycle cycle:', cycle, 'of', cycles)
    receivedVideo = false
    observingLiveMedia = true
    started = Date.now()
    awaitingOwnedRoom = true
    await device.writeLine(toggleTap)
    // Daily join and avatar startup are not playback. The official SDK took
    // almost ten seconds after room join to receive bot_ready in comparison.
    // Never consume the entire media observation window before tracks exist.
    const startupDeadline = Date.now() + 30000

    while (!receivedVideo && !crashed && phase !== 'error' && Date.now() < startupDeadline) {
      if (checkLoading) {
        await device.writeLine('GEADEV NODE dot')
      }

      await readFor(250)
    }

    if (checkLoading) {
      console.info(
        'Loading dot positions:',
        [...loadingPositions.values()].map((ys) => [...ys]),
      )

      if (loadingPositions.size !== 3 || [...loadingPositions.values()].some((ys) => ys.size < 2)) {
        throw new Error('Each loading dot must move through at least two positions.')
      }
    }

    if (receivedVideo && !crashed) {
      console.info(await command('GEADEV NODE avatar-video', ['GEADEV:NODE'], 5000))
      console.info('Avatar playback observation started:', Date.now() - started, 'ms')
      if (process.argv.includes('--unmonitored')) {
        console.info(
          'Before closing USB monitor:',
          await command('GEADEV VIDEOSTATS', ['GEADEV:VIDEOSTATS'], 5000),
        )
        await device.close()
        await delay(playbackMs)
        device = await SerialDevice.open({ path: port, baudRate: 115200 })
        console.info(
          `After ${playbackMs} ms without a USB monitor:`,
          await command('GEADEV VIDEOSTATS', ['GEADEV:VIDEOSTATS'], 5000),
        )
        await readFor(300)
      } else {
        console.info(
          'Before monitored playback:',
          await command('GEADEV VIDEOSTATS', ['GEADEV:VIDEOSTATS'], 5000),
        )
        if (process.argv.includes('--task-stats')) {
          await device.writeLine('GEADEV TASKSTATS')
          await device.writeLine('GEADEV FLUSHSTATS')
          await readFor(200)
        }

        if (regularReply) {
          const replyDeadline = Date.now() + 35000

          while (
            !regularReplyStartedAt &&
            !externalConversation &&
            !crashed &&
            phase !== 'error' &&
            Date.now() < replyDeadline
          ) {
            await readFor(250)
          }

          if (!regularReplyStartedAt) {
            throw new Error('No regular reply after the acoustic story request.')
          }
        }

        await readFor(playbackMs)
        console.info(
          `After ${playbackMs} ms of monitored playback:`,
          await command('GEADEV VIDEOSTATS', ['GEADEV:VIDEOSTATS'], 5000),
        )
        if (process.argv.includes('--task-stats')) {
          await device.writeLine('GEADEV TASKSTATS')
          await device.writeLine('GEADEV FLUSHSTATS')
          await readFor(200)
        }
      }

      console.info(await command('GEADEV NODE avatar-video', ['GEADEV:NODE'], 5000))
    } else {
      console.error('No decoded avatar video within the bounded startup window.')
    }

    if (crashed || watchdog || phase === 'error' || !receivedVideo) {
      break
    }

    if (cycle < cycles) {
      observingLiveMedia = false
      await device.writeLine(toggleTap)
      await readFor(500)
      await terminateRooms()
      const cleanupDeadline = Date.now() + 30000

      while (!crashed && phase !== 'idle' && Date.now() < cleanupDeadline) {
        await readFor(250)
      }

      console.info(await command('GEADEV MEM', ['GEADEV:MEM'], 5000))
      if (crashed || phase !== 'idle') {
        throw new Error(`Cycle ${cycle} cleanup did not return to idle: ${phase}`)
      }

      await readFor(1000)
    }
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)

  cleanupErrors.push(message)
  console.error('Device observation failed:', message)
} finally {
  clearTimeout(overlapTimer)
  clearTimeout(calibrationTimer)
  if (overlapPlayer && overlapPlayer.exitCode === null) {
    overlapPlayer.kill()
  }

  observingLiveMedia = false
  try {
    // A reboot returns to idle: never mistake a Start tap for Stop after a crash.
    if (!crashed && !externalConversation && (phase === 'connecting' || phase === 'connected')) {
      try {
        await device.writeLine(toggleTap)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)

        cleanupErrors.push(message)
        console.error('Could not send Stop over USB:', message)
      }
    }

    try {
      await terminateRooms()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      cleanupErrors.push(message)
      console.error(message)
    }

    // Always collect the device's Stop/cleanup logs, even if the hosted API
    // acknowledged termination without actually reporting a closed room.
    try {
      await readFor(4000)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      cleanupErrors.push(message)
      console.error('Could not read Stop/cleanup logs:', message)
    }

    // Account for a creation response that arrived while cleanup was pending.
    try {
      await terminateRooms()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      cleanupErrors.push(message)
      console.error(message)
    }

    try {
      console.info(await command('GEADEV MEM', ['GEADEV:MEM'], 5000))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      cleanupErrors.push(message)
      console.error('Could not read final device memory:', message)
    }

    if (captureVideo && !crashed && phase === 'idle') {
      await device.writeLine('GEADEV VP8CAPTURE SAVE')
      await readFor(3000)
    }

    console.info('Diagnostic result:', {
      phase,
      crashed,
      watchdog,
      rooms: rooms.size,
      ended: finished.size,
      connected,
      receivedAudio,
      receivedVideo,
      sentMicrophone,
      decodedVideoFrames,
      capturedVideoFrames,
      audioQueueDrops,
      cleanupErrors,
      externalConversation,
      ...(acousticOverlap ? { overlapTranscription, repeatTranscription } : {}),
    })
    if (
      crashed ||
      watchdog ||
      !rooms.size ||
      !connected ||
      !receivedAudio ||
      !receivedVideo ||
      !sentMicrophone ||
      decodedVideoFrames < 2 ||
      (captureVideo && !capturedVideoFrames) ||
      audioQueueDrops > 0 ||
      (acousticOverlap && !overlapTranscription) ||
      cleanupErrors.length > 0 ||
      externalConversation ||
      phase !== 'idle' ||
      finished.size !== rooms.size
    ) {
      process.exitCode = 1
    }
  } finally {
    try {
      if (profiling && !crashed) {
        console.info(await command('GEADEV VP8PROFILE OFF', ['GEADEV:VP8PROFILE'], 5000))
      }
    } finally {
      try {
        if (captureVideo && !crashed) {
          console.info(
            await command('GEADEV VP8CAPTURE CANCEL', ['GEADEV:VP8CAPTURE CANCELLED'], 5000),
          )
        }
      } finally {
        await device.close()
      }
    }
  }
}
