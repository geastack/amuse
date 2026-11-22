import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { BridgeCall } from '../src/services/BridgeCall.ts'
import { VideoBridge } from '../src/services/VideoBridge.ts'

class Socket {
  static current: Socket
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null

  constructor() {
    Socket.current = this
    queueMicrotask(() => this.onopen?.())
  }

  send(): void {}

  close(): void {}

  deliver(event: string, data?: object): void {
    this.onmessage?.({ data: JSON.stringify({ event, data }) })
  }
}

class Pcm {
  static current: Pcm
  inputs = 0
  uploads = 0
  receives = 0
  startupMs: number | undefined
  uploadPrefix = ''
  closes = 0

  constructor() {
    Pcm.current = this
  }

  receiveFrom(_socket: Socket, _prefix: string, _suffix: string, startupMs: number): void {
    this.receives++
    this.startupMs = startupMs
  }

  setInput(): void {
    this.inputs++
  }

  pipeTo(_socket: Socket, prefix: string): void {
    this.uploads++
    this.uploadPrefix = prefix
  }

  close(): void {
    this.closes++
  }
}

async function fixture(
  run: (
    call: BridgeCall,
    state: { captures: number; stops: number },
    release: () => void,
  ) => Promise<void>,
  pending = false,
  warmMicrophone = false,
): Promise<void> {
  const descriptors = new Map(
    ['WebSocket', 'PcmAudioStream', 'navigator'].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  )
  const state = { captures: 0, stops: 0 }
  const stream = { getTracks: () => [{ stop: () => state.stops++ }] } as unknown as MediaStream
  let release = () => {}

  const capture = pending
    ? new Promise<MediaStream>((resolve) => {
        release = () => resolve(stream)
      })
    : Promise.resolve(stream)

  Object.defineProperties(globalThis, {
    WebSocket: { configurable: true, value: Socket },
    PcmAudioStream: { configurable: true, value: Pcm },
    navigator: {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => {
            state.captures++

            return capture
          },
        },
      },
    },
  })
  const bridge = new VideoBridge('http://example.test', 'x'.repeat(32), 410, 502)

  bridge.start = async () => 'http://example.test/streams/test'
  const call = new BridgeCall(bridge, undefined, warmMicrophone)

  try {
    await call.join({
      url: 'https://example.daily.co/test',
      token: 'test',
      userName: 'Test',
      audioSource: true,
      videoSource: false,
      startAudioOff: false,
    })
    await run(call, state, release)
  } finally {
    await call.leave()
    for (const [key, descriptor] of descriptors) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor)
      } else {
        Reflect.deleteProperty(globalThis, key)
      }
    }
  }
}

test('hardware capture stays unopened until greeting completion, then starts once', async () => {
  await fixture(async (_call, state) => {
    assert.equal(Pcm.current.receives, 1)
    assert.equal(Pcm.current.startupMs, 0)
    assert.equal(state.captures, 0)
    assert.equal(Pcm.current.uploads, 0)
    Socket.current.deliver('avatar')
    assert.equal(state.captures, 0)
    Socket.current.deliver('microphone-ready')
    Socket.current.deliver('microphone-ready')
    await setImmediate()
    assert.equal(state.captures, 1)
    assert.equal(Pcm.current.inputs, 1)
    assert.equal(Pcm.current.uploads, 1)
  })
})

test('native capture warms AEC before greeting even when bot_ready was missed', async () => {
  await fixture(
    async (_call, state) => {
      assert.equal(state.captures, 1)
      assert.equal(Pcm.current.uploadPrefix, '{"pcm":"')
      Socket.current.deliver('microphone-ready')
      await setImmediate()
      assert.equal(state.captures, 1)
      assert.equal(Pcm.current.uploads, 1)
    },
    false,
    true,
  )
})

test('Stop while hardware capture is opening releases the late track without uploading', async () => {
  await fixture(async (call, state, release) => {
    Socket.current.deliver('microphone-ready')
    assert.equal(state.captures, 1)
    await call.leave()
    release()
    await setImmediate()
    assert.equal(state.stops, 1)
    assert.equal(Pcm.current.inputs, 0)
    assert.equal(Pcm.current.uploads, 0)
  }, true)
})

test('panic closes PCM immediately and ignores later microphone-ready messages', async () => {
  await fixture(async (call, state) => {
    call.silence()
    assert.equal(Pcm.current.closes, 1)
    Socket.current.deliver('microphone-ready')
    await setImmediate()
    assert.equal(state.captures, 0)
    assert.equal(Pcm.current.inputs, 0)
  })
})
