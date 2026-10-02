import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Conversation } from '../src/services/Conversation.ts'

import type {
  AvatarCall,
  CallJoinOptions,
  CallEvent,
  CallEventData,
  ControlMessage,
  HostedRoom,
  HostedStatus,
  Phase,
  RoomApiClient,
} from '../src/services/types.ts'
import type { VideoPlayback } from '../src/services/Playback.ts'
import type { VideoBridgeClient } from '../src/services/VideoBridge.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })

  return { promise, resolve }
}

class FakeCall implements AvatarCall {
  destroyed = false
  joins: CallJoinOptions[] = []
  messages: ControlMessage[] = []
  microphone: boolean[] = []
  private listeners = new Map<CallEvent, (event: CallEventData | undefined) => void>()

  on(name: CallEvent, listener: (event: CallEventData | undefined) => void): this {
    this.listeners.set(name, listener)

    return this
  }

  emit(name: CallEvent, event: CallEventData): void {
    this.listeners.get(name)?.(event)
  }

  async join(options: CallJoinOptions): Promise<void> {
    this.joins.push(options)
  }

  sendAppMessage(message: ControlMessage): void {
    this.messages.push(message)
  }

  setLocalAudio(enabled: boolean): void {
    this.microphone.push(enabled)
  }

  async leave(): Promise<void> {}

  async destroy(): Promise<void> {
    this.destroyed = true
  }
}

class FakeMedia implements VideoPlayback {
  async setSource(): Promise<void> {
    await this.play()
  }

  pauses = 0
  paused = false
  srcObject: HTMLMediaElement['srcObject'] = null
  onplaying: HTMLVideoElement['onplaying'] = null

  onPlaying(callback: () => void): void {
    this.onplaying = callback
  }

  stop(): void {
    this.pause()
    this.srcObject = null
  }

  async setTrack(): Promise<void> {
    await this.play()
  }

  pause(): void {
    this.paused = true
    this.pauses++
  }

  async play(): Promise<void> {
    this.paused = false
  }
}

function setup(
  api: Partial<RoomApiClient> = {},
  videoBridge: VideoBridgeClient = {
    start: async () => 'http://bridge/stream',
    stop: async () => {},
  },
) {
  const state: { phase: Phase; message: string }[] = []
  const room: HostedRoom = {
    room_url: 'https://example.daily.co/test',
    token: 'test-token',
    session_id: 'test-session',
    image_url: 'https://example.com/avatar.jpg',
  }
  const call = new FakeCall()
  const conversation = new Conversation({
    videoBridge,
    createCall: () => call,
    api: {
      create: async () => room,
      status: async () => ({ session_status: 'COMPLETED' }),
      terminate: async () => {},
      ...api,
    },
    agentId: 'zuck',
    agentName: 'Zuck',
    onChange: (phase, message) => {
      state.push({ phase, message })
    },
    onVideo: () => {},
  })

  return { conversation, call, messages: call.messages, microphone: call.microphone, state, room }
}

test('Stop during video observer registration closes the late observer without starting playback', async () => {
  const source = deferred<string>()
  const entered = deferred<void>()
  const observers: HostedRoom[] = []
  let stops = 0
  const { conversation, room, call, state } = setup(
    {},
    {
      start: (created) => {
        observers.push(created)
        entered.resolve()

        return source.promise
      },
      stop: async () => {
        stops++
      },
    },
  )
  const media = new FakeMedia()
  let plays = 0

  media.setSource = async () => {
    plays++
  }

  conversation.attach(media)
  const starting = conversation.start()

  await entered.promise
  const stopping = conversation.stop()

  assert.equal(media.paused, true)
  source.resolve('http://example.test/stream')
  await Promise.all([starting, stopping])
  assert.deepEqual(observers, [room])
  assert.equal(plays, 0)
  assert.equal(stops, 1)
  assert.equal(call.destroyed, true)
  assert.equal(state.at(-1)?.phase, 'idle')
})

test('joins hands-free without interrupting the hosted welcome message on bot_ready', async () => {
  const { conversation, call, messages } = setup()

  try {
    await conversation.start()
    assert.equal(call.joins[0].token, 'test-token')
    assert.equal(call.joins[0].audioSource, true)
    assert.equal(call.joins[0].videoSource, false)
    call.emit('app-message', {
      fromId: 'avatar',
      data: { type: 'agent_transcription', text: "Hey, I'm Zuck..." },
    })
    call.emit('app-message', {
      fromId: 'avatar',
      data: { type: 'bot_ready' },
    })
    call.emit('app-message', {
      fromId: 'avatar',
      data: { type: 'bot_ready' },
    })
    assert.equal(messages.filter((message) => message.event === 'chat-msg').length, 0)
  } finally {
    await conversation.stop()
  }
})

test('starts the selected character and waits for Stop confirmation before another call', async () => {
  const termination = deferred<HostedStatus>()
  const requested: string[] = []
  const { conversation, room, state } = setup({
    create: async (agentId) => {
      requested.push(agentId)

      return {
        room_url: 'https://example.daily.co/characters',
        token: 'test-token',
        session_id: agentId,
        image_url: 'https://example.com/avatar.jpg',
      }
    },
    status: () => termination.promise,
  })

  try {
    await conversation.start('alfred-agent', 'Alfred')
    assert.deepEqual(requested, ['alfred-agent'])
    assert.equal(conversation.room?.session_id, 'alfred-agent')
    assert.equal(state.at(-1)?.message, 'Alfred is joining…')

    const stopping = conversation.stop()

    await conversation.start('felipe-agent', 'Felipe')
    assert.deepEqual(requested, ['alfred-agent'])
    termination.resolve({ session_status: 'COMPLETED' })
    await stopping
    await conversation.start('felipe-agent', 'Felipe')
    assert.deepEqual(requested, ['alfred-agent', 'felipe-agent'])
    assert.equal(conversation.room?.session_id, 'felipe-agent')
    assert.equal(state.at(-1)?.message, 'Felipe is joining…')
    assert.notEqual(conversation.room, room)
  } finally {
    termination.resolve({ session_status: 'COMPLETED' })
    await conversation.stop()
  }
})

test('a pending room creation retains its character when another Start is attempted', async () => {
  const creation = deferred<HostedRoom>()
  const requested: string[] = []
  const { conversation, room, state } = setup({
    create: (agentId) => {
      requested.push(agentId)

      return creation.promise
    },
  })
  const starting = conversation.start('jojo-agent', 'Jojo')

  try {
    await conversation.start('todd-agent', 'Todd')
    creation.resolve(room)
    await starting
    assert.deepEqual(requested, ['jojo-agent'])
    assert.equal(state.at(-1)?.message, 'Jojo is joining…')
  } finally {
    creation.resolve(room)
    await starting
    await conversation.stop()
  }
})

test('Stop during creation closes the call and terminates the late room without joining', async () => {
  const creation = deferred<HostedRoom>()
  const terminated: string[] = []
  const { conversation, room, call, state } = setup({
    create: () => creation.promise,
    terminate: async (id) => {
      terminated.push(id)
    },
  })
  const start = conversation.start()
  const stop = conversation.stop()

  assert.equal(state.at(-1)?.phase, 'closing')
  await conversation.start()
  creation.resolve(room)
  await Promise.all([start, stop])
  assert.equal(call.joins.length, 0)
  assert.deepEqual(terminated, [room.session_id])
  assert.equal(call.destroyed, true)
  assert.equal(state.at(-1)?.phase, 'idle')
})

test('Stop releases local playback immediately while remote confirmation is pending', async () => {
  const termination = deferred<HostedStatus>()
  const { conversation, state, microphone, call } = setup({ status: () => termination.promise })
  const video = new FakeMedia()

  conversation.attach(video)
  await conversation.start()
  const stop = conversation.stop()

  assert.equal(video.paused, true)
  assert.equal(microphone.at(-1), false)
  assert.equal(state.at(-1)?.phase, 'closing')
  assert.equal(call.destroyed, false)
  termination.resolve({ session_status: 'COMPLETED' })
  await stop
  assert.equal(call.destroyed, true)
  assert.equal(state.at(-1)?.phase, 'idle')
})

test('Stop cancels a pending media join before waiting for it', async () => {
  const { conversation, call, state } = setup()
  let rejectJoin!: (error: Error) => void
  const joining = new Promise<void>((_, reject) => {
    rejectJoin = reject
  })
  const entered = deferred<void>()

  call.join = () => {
    entered.resolve()

    return joining
  }

  call.leave = async () => {
    rejectJoin(new Error('Join canceled'))
  }

  const start = conversation.start()

  await entered.promise
  await conversation.stop()
  await start
  assert.equal(call.destroyed, true)
  assert.equal(state.at(-1)?.phase, 'idle')
})

test('transcription events never pause the ongoing avatar stream', async () => {
  const { conversation, call } = setup()
  const media = new FakeMedia()

  conversation.attach(media)
  try {
    await conversation.start()
    call.emit('app-message', {
      fromId: 'avatar',
      data: { type: 'agent_transcription', transcription: 'Still talking' },
    })
    call.emit('app-message', {
      fromId: 'avatar',
      data: { type: 'user_transcription', transcription: 'Hello' },
    })
    assert.equal(media.pauses, 0)
  } finally {
    await conversation.stop()
  }
})

test('room rejection preserves the useful error and releases the unused call', async () => {
  const { conversation, state, call } = setup({
    create: async () => {
      throw new Error('Out of credits')
    },
  })

  await conversation.start()
  assert.deepEqual(state.at(-1), { phase: 'error', message: 'Out of credits' })
  assert.equal(call.destroyed, true)
  assert.equal(conversation.room, null)
})

test('a failed signaling join still terminates the hosted session through HTTP', async () => {
  const terminated: string[] = []
  const { conversation, call, room, state } = setup({
    terminate: async (id) => {
      terminated.push(id)
    },
  })

  call.join = async () => {
    throw new Error('Signaling failed')
  }

  call.sendAppMessage = () => {
    throw new Error('Socket is not joined')
  }

  await conversation.start()
  assert.deepEqual(terminated, [room.session_id])
  assert.equal(call.destroyed, true)
  assert.equal(conversation.room, null)
  assert.equal(state.at(-1)?.message, 'Signaling failed')
})

test('missing bridge configuration fails before creating a hosted room', async () => {
  let creations = 0
  const phases: Phase[] = []
  const conversation = new Conversation({
    videoBridge: { start: async () => '', stop: async () => {} },
    createCall: () => {
      throw new Error('Set VIDEO_BRIDGE_URL and VIDEO_BRIDGE_TOKEN (at least 32 characters).')
    },
    api: {
      create: async () => {
        creations++
        throw new Error('Must not create a room')
      },
      status: async () => ({ session_status: 'COMPLETED' }),
      terminate: async () => {},
    },
    agentId: 'todd',
    onChange: (phase) => phases.push(phase),
    onVideo: () => {},
  })

  await conversation.start()
  assert.equal(creations, 0)
  assert.equal(conversation.room, null)
  assert.equal(phases.at(-1), 'error')
})
