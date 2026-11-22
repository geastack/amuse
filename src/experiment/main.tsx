import { Audio, Component, Display, Store, WiFi, mount } from '@geastack/core'
import type { HTMLVideoElement, WebSocketConstructor, WebSocketInstance } from '@geastack/core'
import { RealtimeSession } from '../../../spark/src/services/RealtimeSession.ts'
import { createSessionConfig } from '../../../spark/src/config/session.ts'
import floraCharacter from '../../../spark/src/components/characters/flora/character.ts'
import type { Character } from '../../../spark/src/config/types.ts'
import { BridgeCall } from '../services/BridgeCall.ts'
import { Conversation } from '../services/Conversation.ts'
import { VideoBridge } from '../services/VideoBridge.ts'
import { VideoPlayer } from '../services/Playback.ts'
import type { HostedRoom, HostedStatus, RoomApiClient } from '../services/types.ts'
import { isRecord, parseRoom, parseStatus } from '../services/types.ts'
import './style.css'

declare const WebSocket: WebSocketConstructor
const board = Display.width === 368 ? 'amoled18' : 'amoled206'
const bridgeUrl = process.env.VIDEO_BRIDGE_URL
const secret = process.env.VIDEO_BRIDGE_TOKEN
const labUrl = (bridgeUrl as string).replace(/:\d+\/?$/, ':8781')
let control: WebSocketInstance | null = null
let video: HTMLVideoElement | null = null
let reconnect: ReturnType<typeof setTimeout> | undefined
let generation = 0
let zuckCall: BridgeCall | null = null

class LabState extends Store {
  character = board === 'amoled18' ? 'zuck' : 'flora'
  phase = 'idle'
  message = 'Connect from the Audio Lab web page'
  linked = false
  videoReady = false
}

const state = new LabState()

function report(): void {
  control?.send(
    JSON.stringify({
      type: 'state',
      board,
      character: state.character,
      phase: state.phase,
      message: state.message,
      opening: state.character === 'flora' ? flora.opening : false,
      playing: state.character === 'flora' ? flora.playing : !(zuckCall?.drained ?? true),
      queuedMs:
        state.character === 'flora' ? (flora.audio?.queuedMs ?? 0) : (zuckCall?.queuedMs ?? 0),
      playedMs:
        state.character === 'flora' ? (flora.audio?.playedMs ?? 0) : (zuckCall?.playedMs ?? 0),
      time: Date.now(),
    }),
  )
}

function update(phase: string, message: string): void {
  state.phase = phase
  state.message = message
  report()
}

async function request(path: string, body?: string): Promise<unknown> {
  const handle = fetchAsync(labUrl + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body,
  })

  if (!handle) {
    throw new Error('Lab controller unreachable')
  }

  try {
    while (!fetchReady(handle)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
    }

    const response = fetchResult(handle)

    if (!response.ok) {
      throw new Error(`Lab request failed (${response.status})`)
    }

    return await response.json()
  } finally {
    fetchRelease(handle)
  }
}

class LabRooms implements RoomApiClient {
  async create(): Promise<HostedRoom> {
    return parseRoom(await request(`/device/${board}/rooms`, '{}'))
  }

  async status(id: string): Promise<HostedStatus> {
    return parseStatus(await request(`/device/${board}/rooms/${id}`))
  }

  async terminate(id: string): Promise<void> {
    await request(`/device/${board}/rooms/${id}/stop`, '{}')
  }
}

const bridge = new VideoBridge(bridgeUrl as string, secret as string, Display.width, Display.height)
const zuck = new Conversation({
  videoBridge: bridge,
  createCall: (framing) => {
    zuckCall = new BridgeCall(bridge, framing, true)

    return zuckCall
  },
  api: new LabRooms(),
  agentId: 'zuck',
  agentName: 'Zuck',
  onChange: update,
  onVideo: (ready) => {
    state.videoReady = ready
  },
})
const flora = new RealtimeSession((message) => {
  const event: unknown = JSON.parse(message)

  if (isRecord(event) && event.type === 'state' && typeof event.phase === 'string') {
    update(event.phase, typeof event.message === 'string' ? event.message : '')
  }
})

async function stop(): Promise<void> {
  flora.stop()
  await zuck.stop()
  state.videoReady = false
  update('idle', 'Stopped')
}

function silencePlayback(): void {
  // Remove PCM producers first. Codec volume takes the writer's mutex and
  // can otherwise wait behind the queued reply before it reaches zero.
  flora.audio?.close()
  zuckCall?.silence()
}

function panic(): void {
  silencePlayback()
  ++generation
  control?.send(JSON.stringify({ type: 'panic', board }))
  Audio.setVolume(0)
  void stop()
}

async function command(value: unknown): Promise<void> {
  if (!isRecord(value) || typeof value.command !== 'string') {
    return
  }

  const id = typeof value.id === 'string' ? value.id : ''

  try {
    if (value.command === 'stop' || value.command === 'panic') {
      if (value.command === 'panic') {
        silencePlayback()
        Audio.setVolume(0)
      }

      ++generation
      await stop()
    } else if (value.command === 'start') {
      const current = ++generation

      await stop()
      if (current !== generation) {
        throw new Error('Start cancelled')
      }

      if (typeof value.speaker === 'number') {
        Audio.setVolume(value.speaker)
      }

      state.character = value.character === 'flora' ? 'flora' : 'zuck'
      if (state.character === 'flora') {
        const character = floraCharacter as Character

        await flora.start({
          type: 'start',
          apiKey: secret as string,
          characterId: 'flora',
          sessionConfig: createSessionConfig(character),
          sampleRate: 24000,
          realtimeUrl: labUrl.replace(/^http/, 'ws') + `/realtime/${board}`,
        })
      } else {
        await zuck.start()
      }
    } else if (value.command === 'say' && typeof value.text === 'string') {
      if (state.character !== 'zuck') {
        throw new Error('Flora speech is controlled by the gateway')
      }

      zuck.sendText(value.text)
    } else if (value.command === 'microphone' && typeof value.enabled === 'boolean') {
      for (const track of flora.microphone?.getAudioTracks() ?? []) {
        track.enabled = value.enabled
      }
    }

    control?.send(JSON.stringify({ type: 'ack', id, ok: true }))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Command failed'

    update('error', message)
    control?.send(JSON.stringify({ type: 'ack', id, ok: false, error: message }))
  }
}

function connect(): void {
  const socket = new WebSocket(labUrl.replace(/^http/, 'ws') + '/device')

  control = socket
  socket.onopen = () => {
    state.linked = true
    socket.send(JSON.stringify({ type: 'hello', board, token: secret }))
    report()
  }

  socket.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        void command(JSON.parse(event.data))
      } catch {
        update('error', 'Invalid lab command')
      }
    }
  }

  socket.onerror = () => {
    state.linked = false
  }

  socket.onclose = () => {
    state.linked = false
    control = null
    void stop()
    if (reconnect !== undefined) {
      clearTimeout(reconnect)
    }

    reconnect = setTimeout(connect, 2000)
  }
}

class LabApp extends Component {
  onAfterRender(): void {
    if (!video) {
      video = document.getElementById('lab-video') as HTMLVideoElement | null
      if (video) {
        zuck.attach(new VideoPlayer(video))
      }
    }
  }

  template() {
    return (
      <div
        class="lab"
        style={{ width: Display.width, height: Display.height }}
        onPointerDown={() => panic()}
      >
        <video
          id="lab-video"
          class={state.videoReady ? 'lab-video visible' : 'lab-video'}
          autoPlay
          playsInline
          muted
        />
        <div class="lab-label">AUDIO LAB · TAP TO SILENCE BOTH</div>
        {!state.videoReady && (
          <div class="lab-character">{state.character === 'flora' ? 'FLORA' : 'ZUCK'}</div>
        )}
        <div class="lab-status">
          {state.phase} · {state.linked ? 'Controller online' : 'Reconnecting'}
        </div>
        <div class="lab-message">{state.message}</div>
      </div>
    )
  }
}

export function runAudioLab(): void {
  Audio.setVolume(100)
  WiFi.setEnabled(true)
  Display.setBrightness(80)
  Display.setFrameRate(15)
  mount(LabApp)
  connect()
  setInterval(() => {
    if (state.linked) {
      report()
    }
  }, 1000)
}
