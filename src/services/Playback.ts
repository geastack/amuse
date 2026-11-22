import type { HTMLVideoElement } from '@geastack/core'

export interface VideoPlayback {
  setSource(url: string): Promise<void>
  stop(): void
  onPlaying(callback: () => void): void
}

export class VideoPlayer implements VideoPlayback {
  constructor(private readonly element: HTMLVideoElement) {}

  onPlaying(callback: () => void): void {
    this.element.onplaying = callback
  }

  async setSource(url: string): Promise<void> {
    console.log(`[Amuse] Opening video; URL length: ${url.length}`)
    this.element.src = url
    console.log(`[Amuse] Video URL assigned; length: ${this.element.src.length}`)
    await this.element.play()
    console.log('[Amuse] Video playback started')
  }

  stop(): void {
    this.element.pause()
    this.element.src = ''
  }
}
