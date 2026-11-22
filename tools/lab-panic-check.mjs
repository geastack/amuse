/** Exercise the native touchscreen event path while both boards have speech queued. */
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { SerialDevice } from '../node_modules/@geastack/cli/src/device/serial.mjs'

const { values } = parseArgs({
  options: {
    board: { type: 'string', default: 'amoled18' },
    'zuck-board': { type: 'string', default: 'amoled18' },
    'raw-capture': { type: 'boolean', default: false },
  },
})
if (![values.board, values['zuck-board']].every((b) => ['amoled18', 'amoled206'].includes(b)))
  throw Error('Unknown board')
const zuck = values['zuck-board'],
  flora = zuck === 'amoled18' ? 'amoled206' : 'amoled18'
const base = 'http://127.0.0.1:8781'
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const get = async () => {
  const boards = (await (await fetch(base + '/api/state')).json()).boards
  return [boards.find((b) => b.id === zuck), boards.find((b) => b.id === flora)]
}
async function post(path, body = {}) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  })
  const result = await response.json()
  if (!response.ok) throw Error(result.error)
  return result
}
async function wait(predicate, seconds) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    const state = await get()
    if (predicate(state)) return state
    if (state.some((b) => ['error', 'offline'].includes(b.phase))) throw Error('Session failed')
    await pause(100)
  }
  throw Error('Panic check condition timed out')
}
const evidence = { touchedBoard: values.board }
try {
  await post('/api/stop-all')
  await post('/api/board/amoled206/audio', { adc_db: 12, gain: 26.67043 })
  await Promise.all([
    post(`/api/board/${zuck}/start`, { character: 'zuck' }),
    post(`/api/board/${flora}/start`, { character: 'flora' }),
  ])
  await post(`/api/board/${flora}/microphone`, { enabled: false })
  await wait(
    (boards) => boards[0].speakerRms > 200 && Date.now() - boards[0].lastVoiceMs < 1200,
    60,
  )
  if (values['raw-capture']) await post(`/api/board/${zuck}/audio`, { capture: 8 })
  await post(`/api/board/${flora}/say`, {
    text: 'For a speaker silence test, count slowly from one to twenty.',
  })
  evidence.before = await wait(
    (boards) => boards[0].speakerRms > 200 && boards[1].playing && boards[1].queuedMs > 1000,
    15,
  )
  const path = values.board === 'amoled18' ? '/dev/cu.usbmodem101' : '/dev/cu.usbmodem21101'
  const serial = await SerialDevice.open({ path, baudRate: 115200 })
  evidence.touchSentAt = Date.now()
  await serial.writeLine('GEADEV TAP 150 190')
  await serial.close()
  const panicked = await wait((boards) => boards.every((b) => b.panicMuted), 2)
  evidence.controllerPanicDelayMs =
    panicked.find((b) => b.id === values.board).events.findLast((e) => e.type === 'panic').time -
    evidence.touchSentAt
  await wait((boards) => boards.every((b) => b.queuedMs === 0), 2)
  evidence.observedQueueClearMs = Date.now() - evidence.touchSentAt
  evidence.after = await wait(
    (boards) => boards.every((b) => b.phase === 'idle' && !b.closing && b.settings.speaker === 0),
    15,
  )
  evidence.cleanupMs = Date.now() - evidence.touchSentAt
  console.log(JSON.stringify({ ...evidence, before: undefined, after: undefined }))
} finally {
  await post('/api/stop-all')
  const path = `.gea/lab-panic-${Date.now()}.json`
  writeFileSync(path, JSON.stringify(evidence, null, 2))
  console.log('Panic evidence:', path)
}
