import type { VideoFraming } from './VideoBridge.ts'
import type { AvatarCall, ConversationOptions, HostedRoom, Phase } from './types.ts'
import { isRecord } from './types.ts'

import type { VideoPlayback } from './Playback.ts'

const ended = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT'])

export class Conversation {
  private readonly options: ConversationOptions
  private call: AvatarCall | null = null
  private video: VideoPlayback | null = null
  room: HostedRoom | null = null
  private opening: Promise<void> | null = null
  private closing: Promise<void> | null = null
  phase: Phase = 'idle'
  private message = ''
  private stopping = false
  private watchdog: ReturnType<typeof setTimeout> | undefined

  constructor(options: ConversationOptions) {
    this.options = options
  }

  attach(video: VideoPlayback): void {
    this.video = video
    console.log('[Amuse] Video player attached')
    video.onPlaying(() => {
      if (!this.stopping && this.call) {
        this.options.onVideo(true)
        this.update('connected', '')
        if (this.watchdog !== undefined) {
          clearTimeout(this.watchdog)
        }
      }
    })
  }

  private update(phase: Phase, message: string): void {
    console.log(`[Amuse] ${phase}`)
    this.phase = phase
    this.message = message
    this.options.onChange(phase, message)
  }

  async start(
    agentId = this.options.agentId,
    agentName = this.options.agentName ?? 'The avatar',
    framing?: VideoFraming,
  ): Promise<void> {
    if (this.call || this.opening || this.closing || this.room) {
      return
    }

    this.stopping = false
    this.update('connecting', 'Connecting…')
    this.opening = this.open(agentId, agentName, framing)
    try {
      await this.opening
    } catch (error) {
      if (!this.stopping) {
        this.update('error', error instanceof Error ? error.message : 'Could not connect.')
      }
    } finally {
      this.opening = null
    }

    if (this.phase === 'error') {
      const message = this.message

      // A returned room is still a billable resource even if join failed.
      if (this.room) {
        await this.stop(message)
      } else {
        await this.destroyCall()
      }
    }
  }

  private async open(agentId: string, agentName: string, framing?: VideoFraming): Promise<void> {
    const call = this.options.createCall(framing)

    this.call = call
    call.on('app-message', (event) => {
      if (!event || this.call !== call) {
        return
      }

      const data = event.data

      if (!isRecord(data)) {
        return
      }

      console.log(`[Amuse] Avatar event ${typeof data.type === 'string' ? data.type : 'untyped'}`)

      if (this.stopping) {
        call.sendAppMessage({ event: 'force-end' }, '*')

        return
      }

      // Hosted agents speak their configured welcome message automatically.
      // bot_ready can arrive after speech starts; requesting an opener here
      // interrupts that speech and starts the same greeting a second time.
      if (data?.type === 'idle_timeout') {
        void this.stop('Conversation ended.')
      } else if (data?.type === 'daily_error' || data?.type === 'video_generation_error') {
        void this.stop('The avatar connection failed. Please try again.')
      }
    })
    call.on('error', () => {
      if (!this.stopping) {
        void this.stop('Connection lost. Please try again.')
      }
    })
    call.on('left-meeting', () => {
      if (!this.stopping) {
        void this.stop('Conversation ended.')
      }
    })

    // Do not abandon a pending creation on Stop: receive its ID and terminate
    // it through hosted control. No media join is needed for a canceled room.
    this.room = await this.options.api.create(agentId)
    if (this.stopping) {
      return
    }

    console.log(`[Amuse] Room created; joining ${this.room.session_id}`)
    await call.join({
      url: this.room.room_url,
      token: this.room.token,
      userName: 'Gea demo',
      audioSource: !this.stopping,
      videoSource: false,
      startAudioOff: this.stopping,
    })
    console.log('[Amuse] Room joined')
    if (this.stopping) {
      call.setLocalAudio(false)

      return
    }

    this.update('connecting', `${agentName} is joining…`)
    this.watchdog = setTimeout(() => {
      void this.stop('The avatar took too long to join. Please try again.')
    }, 150000)
    const source = await this.options.videoBridge.start(this.room, framing)

    console.log(`[Amuse] Video source ready; player attached: ${this.video !== null}`)

    if (!this.stopping) {
      await this.video?.setSource(source)
    }
  }

  async stop(message = ''): Promise<void> {
    if (this.closing) {
      return this.closing
    }

    this.stopping = true
    if (this.watchdog !== undefined) {
      clearTimeout(this.watchdog)
    }

    this.options.onVideo(false)
    this.update('closing', '')
    this.call?.setLocalAudio(false)
    this.video?.stop()

    this.closing = this.close(message)
    try {
      await this.closing
    } finally {
      this.closing = null
    }
  }

  sendText(message: string): void {
    if (this.stopping || !this.call || this.phase !== 'connected') {
      throw new Error('Connect the avatar before sending text.')
    }

    this.call.sendAppMessage({ event: 'chat-msg', name: 'Experiment', message }, '*')
  }

  private async close(message: string): Promise<void> {
    // Release bridge audio and microphone capture immediately. Closing the socket
    // rejects a pending join; waiting for join before closing deadlocks Stop.
    await this.destroyCall()
    console.log('[Amuse] Waiting for pending creation')
    await this.opening?.catch(() => {})
    try {
      await this.options.videoBridge.stop()
    } catch {
      // Hosted termination below also removes the observer's source. It does
      // not depend on the laptop being reachable during Stop.
      console.log('[Video bridge] Observer cleanup request failed')
    }

    console.log('[Amuse] Terminating avatar')
    const room = this.room

    if (room) {
      let confirmed = false

      try {
        // Hosted control works even when media signaling failed to join.
        await this.options.api.terminate(room.session_id)
      } catch {
        // Retain force-end and status verification below as a fallback.
      }

      for (let attempt = 0; attempt < 12 && !confirmed; attempt++) {
        try {
          this.call?.sendAppMessage({ event: 'force-end' }, '*')
        } catch {
          // Status may already be terminal if the remote side disconnected.
        }

        try {
          const state = await this.options.api.status(room.session_id)

          console.log(`[Amuse] Remote status ${state.session_status}`)
          confirmed = ended.has(state.session_status)
        } catch {
          // A failed status request is not confirmation of termination.
        }

        if (!confirmed) {
          await new Promise<void>((resolve) => setTimeout(() => resolve(), 500))
        }
      }

      if (!confirmed) {
        this.update('cleanup', 'Could not confirm Stop. Tap Retry Stop.')

        return
      }
    }

    await this.destroyCall()
    this.room = null
    this.update(message ? 'error' : 'idle', message)
  }

  private async destroyCall(): Promise<void> {
    const call = this.call

    this.call = null
    if (call) {
      try {
        console.log('[Amuse] Leaving room')
        await call.leave()
      } finally {
        console.log('[Amuse] Destroying call')
        await call.destroy()
        console.log('[Amuse] Call destroyed')
      }
    }
  }

  pageLeaving(): void {
    this.stopping = true
    this.call?.setLocalAudio(false)
    try {
      this.call?.sendAppMessage({ event: 'force-end' }, '*')
    } catch {
      // Abrupt app shutdown is best effort; use Stop for confirmed cleanup.
    }
  }
}
