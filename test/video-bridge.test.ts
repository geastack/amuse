import assert from 'node:assert/strict'
import { test } from 'node:test'
import { VideoBridge } from '../src/services/VideoBridge.ts'

test('bridge registration requests the target pixels and cleans up the returned stream', async () => {
  const streamId = 'a'.repeat(48)
  const requests: { url: string; body: Record<string, unknown> }[] = []
  const releases: number[] = []
  const native = {
    fetchAsync: (url: string, init: { body: string }) => {
      requests.push({ url, body: JSON.parse(init.body) as Record<string, unknown> })

      return requests.length
    },
    fetchReady: () => true,
    fetchResult: () => ({ ok: true, json: async () => ({ stream_id: streamId }) }),
    fetchRelease: (request: number) => releases.push(request),
  }
  const originals = Object.getOwnPropertyDescriptors(globalThis)

  Object.assign(globalThis, native)

  try {
    for (const [width, height] of [
      [368, 448],
      [410, 502],
    ]) {
      const bridge = new VideoBridge('http://bridge', 'b'.repeat(32), width, height)
      const room = {
        room_url: 'https://example.daily.co/test',
        token: 'room-token',
        session_id: 'session',
        image_url: '',
      }

      assert.equal(await bridge.start(room), `http://bridge/streams/${streamId}`)
      assert.deepEqual(requests.at(-1), {
        url: 'http://bridge/streams',
        body: {
          room_url: room.room_url,
          token: room.token,
          width,
          height,
          fit: 'cover',
          background: '#ffffff',
        },
      })
      await bridge.stop()
      assert.deepEqual(requests.at(-1), {
        url: 'http://bridge/stop',
        body: { stream_id: streamId },
      })
    }

    const plush = new VideoBridge('http://bridge', 'b'.repeat(32), 368, 448)

    await plush.start(
      {
        room_url: 'https://example.daily.co/todd',
        token: 'room-token',
        session_id: 'todd',
        image_url: '',
      },
      { fit: 'contain', background: '#000000' },
    )
    assert.equal(requests.at(-1)?.body.fit, 'contain')
    assert.equal(requests.at(-1)?.body.background, '#000000')
    await plush.stop()

    assert.equal(releases.length, requests.length)
  } finally {
    for (const key of Object.keys(native)) {
      if (originals[key]) {
        Object.defineProperty(globalThis, key, originals[key])
      } else {
        Reflect.deleteProperty(globalThis, key)
      }
    }
  }
})

test('bridge configuration is mandatory before registration', () => {
  const room = {
    room_url: 'https://example.daily.co/test',
    token: 'room-token',
    session_id: 'session',
    image_url: '',
  }

  for (const [url, token] of [
    ['', 'b'.repeat(32)],
    ['http://bridge', ''],
    ['http://bridge', 'short'],
  ]) {
    const bridge = new VideoBridge(url, token, 368, 448)

    assert.throws(() => bridge.start(room), /VIDEO_BRIDGE_URL and VIDEO_BRIDGE_TOKEN/)
  }
})
