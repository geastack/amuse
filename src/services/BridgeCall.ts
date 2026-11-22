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
  private microphone: Awaited<ReturnType<typeof navigator.mediaDevices.getUserMedia>> | null = null
  private microphoneRequested = false
  private closed = false
  private readonly listeners = new Map<CallEvent, ((event: CallEventData | undefined) => void)[]>()

  constructor(
    private readonly bridge: VideoBridge,
    private readonly framing?: VideoFraming,
    private readonly warmMicrophone = false,
  ) {}

  get queuedMs(): number {
    return this.pcm?.queuedMs ?? 0
  }

  get playedMs(): number {
    return this.pcm?.playedMs ?? 0
  }

  get drained(): boolean {
    return this.pcm?.drained ?? true
  }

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
            console.log('[Bridge] Opening finished; microphone publication enabled')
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

    // Open playback before capture so AEC sees its speaker reference from startup.
    this.pcm = new PcmAudioStream(16000)
    // Play received PCM immediately, without a device startup reservoir.
    this.pcm.receiveFrom(socket, '{"pcm":"', '"}', 0)
    socket.send('{"event":"ready"}')
    // Train AEC from the first rendered sample even if bot_ready predates
    // our room attachment.
    // The bridge's greeting gate keeps these samples out of the conversation.
    if (this.warmMicrophone) {
      await this.startMicrophone(socket)
    }

    console.log('[Bridge] Speaker connected; waiting for microphone readiness')
  }

  private async startMicrophone(socket: WebSocketInstance): Promise<void> {
    if (this.closed || this.microphoneRequested || !this.pcm) {
      return
    }

    this.microphoneRequested = true
    const microphone = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: { echoCancellation: true },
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
    console.log('[Bridge] Hardware microphone connected for full duplex')
  }

  sendAppMessage(message: ControlMessage, to: string): void {
    this.socket?.send(JSON.stringify({ event: 'app-message', message, to }))
  }

  setLocalAudio(enabled: boolean): void {
    for (const track of this.microphone?.getAudioTracks() ?? []) {
      track.enabled = enabled
    }
  }

  silence(): void {
    this.closed = true
    this.pcm?.close()
  }

  async leave(): Promise<void> {
    this.silence()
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
