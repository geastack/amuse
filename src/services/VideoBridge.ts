import type { HostedRoom } from './types.ts'

export interface VideoFraming {
  fit: 'cover' | 'contain'
  background: string
}

export interface VideoBridgeClient {
  start(room: HostedRoom, framing?: VideoFraming): Promise<string>
  stop(): Promise<void>
}

/** Required LAN media bridge; the app owns hosted session creation. */
export class VideoBridge implements VideoBridgeClient {
  private streamId = ''
  private opening: Promise<string> | null = null

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly width: number,
    private readonly height: number,
  ) {}

  assertConfigured(): void {
    if (!this.url || this.token.length < 32) {
      throw new Error('Set VIDEO_BRIDGE_URL and VIDEO_BRIDGE_TOKEN (at least 32 characters).')
    }
  }

  private async request(path: string, body: string): Promise<unknown> {
    const request = fetchAsync(`${this.url}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body,
    })

    if (!request) {
      throw new Error('Could not connect to the video bridge.')
    }

    try {
      while (!fetchReady(request)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20))
      }

      const response = fetchResult(request)

      if (!response.ok) {
        throw new Error(`Video bridge rejected connection (${response.status}).`)
      }

      return await response.json()
    } finally {
      fetchRelease(request)
    }
  }

  start(room: HostedRoom, framing?: VideoFraming): Promise<string> {
    this.assertConfigured()
    if (this.opening) {
      return this.opening
    }

    this.opening = this.open(room, framing)

    return this.opening
  }

  private async open(room: HostedRoom, framing?: VideoFraming): Promise<string> {
    const response = await this.request(
      '/streams',
      JSON.stringify({
        room_url: room.room_url,
        token: room.token,
        width: this.width,
        height: this.height,
        fit: framing?.fit ?? 'cover',
        background: framing?.background ?? '#ffffff',
      }),
    )

    if (
      typeof response !== 'object' ||
      response === null ||
      !('stream_id' in response) ||
      typeof response.stream_id !== 'string' ||
      !/^[a-f0-9]{48}$/.test(response.stream_id)
    ) {
      throw new Error('Invalid video bridge response.')
    }

    this.streamId = response.stream_id

    return `${this.url}/streams/${this.streamId}`
  }

  async stop(): Promise<void> {
    // A canceled registration still has to return its ID before it can be closed.
    await this.opening?.catch(() => {})
    this.opening = null
    if (!this.streamId) {
      return
    }

    await this.request('/stop', JSON.stringify({ stream_id: this.streamId }))
    this.streamId = ''
  }
}
