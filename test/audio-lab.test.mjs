import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { WebSocket } from 'ws'

test('controller auth, independent sessions, cancelled natural run and concurrent Stop', async () => {
  const token = 'test-controller-token-that-is-never-a-provider-credential'
  const child = spawn(process.execPath, ['tools/audio-lab.mjs'], {
    env: {
      ...process.env,
      AUDIO_LAB_PORT: '8782',
      AUDIO_LAB_DISABLE_USB: '1',
      VIDEO_BRIDGE_TOKEN: token,
      OPENAI_API_KEY: 'test',
      LEMONSLICE_API_KEY: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const peers = []
  const received = []
  let output = ''
  child.stdout.on('data', (data) => {
    output += data
  })
  child.stderr.on('data', (data) => {
    output += data
  })
  try {
    const until = Date.now() + 10000
    while (!output.includes('Audio Lab:') && Date.now() < until)
      await new Promise((r) => setTimeout(r, 20))
    assert.match(output, /Audio Lab:/)
    const base = 'http://127.0.0.1:8782'
    const post = (path, data = {}, origin = base) =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify(data),
      })
    assert.equal((await post('/api/stop-all', {}, 'http://untrusted.example')).status, 403)
    assert.equal((await post('/device/amoled18/rooms')).status, 401)
    const bad = new WebSocket('ws://127.0.0.1:8782/device')
    await once(bad, 'open')
    bad.send(JSON.stringify({ type: 'hello', board: 'amoled18', token: 'wrong' }))
    await once(bad, 'close')
    for (const id of ['amoled18', 'amoled206']) {
      const peer = new WebSocket('ws://127.0.0.1:8782/device')
      peers.push(peer)
      await once(peer, 'open')
      peer.send(JSON.stringify({ type: 'hello', board: id, token }))
      peer.on('message', (raw) => {
        const command = JSON.parse(raw)
        received.push({ board: id, ...command })
        peer.send(
          JSON.stringify({
            type: 'state',
            phase: ['stop', 'panic'].includes(command.command) ? 'idle' : 'connected',
            character: command.character ?? 'zuck',
            opening: false,
            playing: false,
          }),
        )
        peer.send(JSON.stringify({ type: 'ack', id: command.id, ok: true }))
      })
    }
    await new Promise((r) => setTimeout(r, 30))
    assert.equal((await post('/api/board/amoled18/start', { character: 'zuck' })).status, 200)
    assert.equal((await post('/api/board/amoled206/start', { character: 'flora' })).status, 200)
    assert.equal((await post('/api/board/amoled206/speaker-boost', { db: 12 })).status, 200)
    assert.equal((await post('/api/board/amoled206/speaker-boost', { db: 13 })).status, 400)
    assert.equal((await post('/api/board/amoled18/speaker-boost', { db: 6 })).status, 400)
    const boosted = await (await fetch(base + '/api/state')).json()
    assert.equal(boosted.boards.find((b) => b.id === 'amoled206').speakerBoostDb, 12)
    assert.equal((await post('/api/board/amoled18/start', { character: 'unknown' })).status, 400)
    assert.equal((await post('/api/board/amoled206/capture')).status, 400)
    const natural = post('/api/natural', { seconds: 10 })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal((await post('/api/stop-all')).status, 200)
    assert.equal((await natural).status, 400)
    const state = await (await fetch(base + '/api/state')).json()
    assert.equal(state.experiment, null)
    assert.ok(state.boards.every((b) => b.speakerBoostDb === 0))
    assert.deepEqual(
      state.boards.map((b) => b.phase),
      ['idle', 'idle'],
    )
    assert.ok(state.boards.every((b) => b.connected && !b.serial))
    // A physical tap from either authenticated board silences both peers.
    peers[1].send(JSON.stringify({ type: 'panic' }))
    const deadline = Date.now() + 2000
    while (received.filter((m) => m.command === 'panic').length < 2 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(
      received
        .filter((m) => m.command === 'panic')
        .map((m) => m.board)
        .sort(),
      ['amoled18', 'amoled206'],
    )
    assert.equal((await post('/api/panic')).status, 200)
    const muted = await (await fetch(base + '/api/state')).json()
    assert.ok(muted.boards.every((b) => b.panicMuted && b.phase === 'idle'))
    assert.equal((await post('/api/board/amoled18/start', { character: 'zuck' })).status, 200)
    assert.equal(received.at(-1).speaker, 100)
  } finally {
    for (const peer of peers) peer.close()
    child.kill('SIGTERM')
    await once(child, 'exit')
  }
})
