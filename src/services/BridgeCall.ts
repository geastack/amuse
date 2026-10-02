import type {
  PcmAudioStream,
  PcmAudioStreamConstructor,
  WebSocketConstructor,
  WebSocketInstance,
} from '@geastack/core'
import { isRecord } from './types.ts'
import type {
  AvatarCall,
  CallEvent,
  CallEventData,
  CallJoinOptions,
  ControlMessage,
} from './types.ts'
import type { VideoBridge, VideoFraming } from './VideoBridge.ts'

declare const WebSocket: WebSocketConstructor
declare const PcmAudioStream: PcmAudioStreamConstructor

/** One Daily client on the laptop; independent native audio and JPEG connections. */
export class BridgeCall implements AvatarCall {
  private socket: WebSocketInstance | null = null
  private pcm: PcmAudioStream | null = null
  private microphone: MediaStream | null = null
  private microphoneRequested = false
  private closed = false
  private readonly listeners = new Map<CallEvent, ((event: CallEventData | undefined) => void)[]>()

  constructor(
    private readonly bridge: VideoBridge,
    private readonly framing?: VideoFraming,
  ) {}

  on(event: CallEvent, listener: (data: CallEventData | undefined) => void): void {
    const callbacks = this.listeners.get(event) ?? []

    callbacks.push(listener)
    this.listeners.set(event, callbacks)
  }

  private emit(event: CallEvent, data?: CallEventData): void {
    for (const callback of this.listeners.get(event) ?? []) {
      callback(data)
    }
  }

  async join(options: CallJoinOptions): Promise<void> {
    const source = await this.bridge.start(
      {
        room_url: options.url,
        token: options.token,
        session_id: '',
        image_url: '',
      },
      this.framing,
    )

    if (this.closed) {
      throw new Error('Bridge join canceled.')
    }

    const socket = new WebSocket(`${source.replace(/^http/, 'ws')}/audio`)

    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      let opened = false

      socket.onopen = () => {
        opened = true
        resolve()
      }

      socket.onerror = () => {
        if (!opened) {
          reject(new Error('Could not connect to bridge audio.'))
        }

        if (!this.closed) {
          this.emit('error')
        }
      }

      socket.onclose = () => {
        reject(new Error('Bridge audio closed.'))
        if (!this.closed) {
          this.emit('left-meeting')
        }
      }

      socket.onmessage = (event) => {
        if (this.closed || typeof event.data !== 'string') {
          return
        }

        try {
          const message: unknown = JSON.parse(event.data)

          if (isRecord(message) && message.event === 'microphone-ready') {
            void this.startMicrophone(socket).catch(() => {
              if (!this.closed) {
                this.emit('error')
              }
            })
          } else if (isRecord(message) && message.event === 'avatar') {
            this.emit('app-message', {
              data: message.data,
              fromId: typeof message.from === 'string' ? message.from : '',
            })
          }
        } catch {
          this.emit('error')
        }
      }
    })
    if (this.closed) {
      throw new Error('Bridge join canceled.')
    }

    // Open the speaker independently. Do not create an input track here:
    // getUserMedia starts the native ADC, capture task and AEC immediately.
    this.pcm = new PcmAudioStream(16000)
    // Play received PCM immediately, without a device startup reservoir.
    this.pcm.receiveFrom(socket, '{"pcm":"', '"}', 0)
    socket.send('{"event":"ready"}')
    console.info('[Bridge] Speaker connected; hardware microphone remains off during opening')
  }

  private async startMicrophone(socket: WebSocketInstance): Promise<void> {
    if (this.closed || this.microphoneRequested || !this.pcm) {
      return
    }

    this.microphoneRequested = true
    const microphone = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
    })

    if (this.closed || !this.pcm) {
      for (const track of microphone.getTracks()) {
        track.stop()
      }

      throw new Error('Bridge microphone canceled.')
    }

    this.microphone = microphone
    this.pcm.setInput(microphone)
    this.pcm.pipeTo(socket, '{"pcm":"', '"}')
    console.info('[Bridge] Opening finished; hardware microphone started for full duplex')
  }

  sendAppMessage(message: ControlMessage, to: string): void {
    this.socket?.send(JSON.stringify({ event: 'app-message', message, to }))
  }

  setLocalAudio(enabled: boolean): void {
    for (const track of this.microphone?.getAudioTracks() ?? []) {
      track.enabled = enabled
    }
  }

  async leave(): Promise<void> {
    this.closed = true
    this.pcm?.close()
    this.pcm = null
    for (const track of this.microphone?.getTracks() ?? []) {
      track.stop()
    }

    this.microphone = null
    this.socket?.close()
    this.socket = null
  }

  async destroy(): Promise<void> {
    await this.leave()
    this.listeners.clear()
  }
}
