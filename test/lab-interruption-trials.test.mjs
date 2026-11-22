import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

for (const scenario of ['missed', 'muted', 'delayed']) {
  const heldReply = scenario === 'muted'
  const delayedReply = scenario === 'delayed'
  test(
    delayedReply
      ? 'an already silent speaker can wait for delayed recognition and resume its reply'
      : heldReply
        ? 'a recognized reply that remains muted is cut off rather than scored playable'
        : 'failed overlap promptly panics both boards and never starts another trial',
    async () => {
      let questions = 0
      let questionAt = 0
      let panicAt = 0
      let delayedSent = false
      const events = []
      const server = createServer(async (request, response) => {
        let input = ''
        for await (const chunk of request) input += chunk
        JSON.parse(input || '{}')
        const now = Date.now()
        if (request.url.endsWith('/amoled18/say')) {
          events.push({
            type: 'provider',
            event: 'agent_transcription',
            time: now + 1,
            transcript: 'A long garden story.',
          })
        }
        if (delayedReply && questions > 1 && now - questionAt >= 3000 && !delayedSent) {
          delayedSent = true
          events.push(
            {
              type: 'provider',
              event: 'user_transcription',
              time: now,
              transcript: 'Two plus two?',
            },
            { type: 'provider', event: 'agent_transcription', time: now, transcript: 'Four.' },
          )
        }
        if (request.url.endsWith('/amoled206/say')) {
          questions++
          questionAt = now
          if (questions === 1 || heldReply)
            events.push(
              {
                type: 'provider',
                event: 'user_transcription',
                time: now,
                transcript: 'What is two plus two?',
              },
              { type: 'provider', event: 'agent_transcription', time: now, transcript: 'Four.' },
            )
        }
        if (request.url === '/api/panic') panicAt = now
        const boards = ['amoled18', 'amoled206'].map((id) => ({
          id,
          connected: true,
          phase: id === 'amoled206' && now - questionAt < 400 ? 'speaking' : 'listening',
          microphoneReady: true,
          queuedMs: id === 'amoled206' && now - questionAt < 400 ? 200 : 0,
          speakerRms: 1000,
          speakerHeld:
            id === 'amoled18' &&
            questions > 1 &&
            (heldReply || (delayedReply && now - questionAt < 4000)),
          lastVoiceMs: now,
          settings: {},
          stats: {},
          events: id === 'amoled18' ? events : [],
        }))
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ boards }))
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const child = spawn(
        process.execPath,
        ['tools/lab-interruption-trials.mjs', '--trials', delayedReply ? '1' : '2'],
        {
          env: { ...process.env, AUDIO_LAB_URL: `http://127.0.0.1:${server.address().port}` },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      let output = ''
      child.stdout.on('data', (data) => {
        output += data
      })
      child.stderr.on('data', (data) => {
        output += data
      })
      try {
        const [code] = await once(child, 'exit')
        assert.equal(code, 0, output)
        assert.equal(questions, 2)
        if (delayedReply) {
          assert.equal(panicAt, 0, output)
          assert.match(output, /"mode":"overlap".*"recognized":true.*"cutoff":false/)
        } else {
          assert.ok(
            panicAt - questionAt >= (heldReply ? 6000 : 2000) &&
              panicAt - questionAt < (heldReply ? 7500 : 3500),
            output,
          )
          assert.match(output, /"mode":"overlap".*"cutoff":true/)
        }
        assert.doesNotMatch(output, /"trial":2/)
      } finally {
        child.kill()
        server.close()
      }
    },
  )
}
