import test from 'node:test'
import assert from 'node:assert/strict'
import { SpeakerBoost } from '../tools/speaker-boost.mjs'

test('speaker boost bypasses by default and rejects invalid levels', () => {
  const boost = new SpeakerBoost()
  const pcm = Buffer.from([0, 128, 255, 127])
  assert.equal(boost.process(pcm), pcm)
  for (const db of [-1, 13, NaN, Infinity, '6']) assert.throws(() => boost.setGain(db))
})

test('quiet speech is raised while loud positive and negative peaks stay protected', () => {
  const boost = new SpeakerBoost()
  boost.setGain(12)
  const quiet = Buffer.alloc(480)
  for (let i = 0; i < quiet.length; i += 2) quiet.writeInt16LE(i % 4 ? -1000 : 1000, i)
  assert.equal(boost.process(quiet).readInt16LE(0), 3981)
  const loud = Buffer.from(quiet)
  loud.writeInt16LE(-32768, 100)
  loud.writeInt16LE(32767, 102)
  const protectedPcm = boost.process(loud)
  assert.equal(protectedPcm.readInt16LE(100), -28000)
  for (let i = 0; i < protectedPcm.length; i += 2)
    assert.ok(Math.abs(protectedPcm.readInt16LE(i)) <= 28000)
  const first = boost.process(quiet).readInt16LE(0)
  assert.ok(first < 1200, 'gain recovers gradually after a loud peak')
  for (let i = 0; i < 100; i++) boost.process(quiet)
  assert.ok(boost.process(quiet).readInt16LE(0) > 3900)
  boost.setGain(0)
  assert.equal(boost.process(loud), loud)
})
