import { Store } from '@geastack/core'
import { screenWidth } from '../services/display.ts'
import { characters } from '../characters/index.ts'
import type { Character } from '../characters/types.ts'
import session from './ConversationStore.ts'

class CarouselStore extends Store {
  ready = false
  characterIndex = 0
  dragX = 0
  pointer = -1
  private startX = 0
  private startY = 0
  private horizontal = false

  get character(): Character {
    return characters[this.characterIndex]
  }

  get previousCharacter(): Character {
    return characters[(this.characterIndex + characters.length - 1) % characters.length]
  }

  get nextCharacter(): Character {
    return characters[(this.characterIndex + 1) % characters.length]
  }

  get canBrowse(): boolean {
    return this.ready
  }

  private stopForBrowse(): void {
    if (session.phase === 'connecting' || session.phase === 'connected') {
      void session.stop()
    }
  }

  tick(): void {
    if (!this.canBrowse) {
      this.pointer = -1
    }

    if (this.pointer < 0 && this.dragX !== 0) {
      this.dragX = Math.abs(this.dragX) < 4 ? 0 : Math.round(this.dragX * 0.55)
    }
  }

  select(direction: number): void {
    if (!this.canBrowse) {
      return
    }

    this.stopForBrowse()
    this.characterIndex = (this.characterIndex + direction + characters.length) % characters.length
    this.dragX = 0
    this.pointer = -1
  }

  pointerDown(x: number, y: number, pointer: number): void {
    if (!this.canBrowse || this.pointer >= 0 || this.dragX !== 0) {
      return
    }

    this.pointer = pointer
    this.startX = x
    this.startY = y
    this.horizontal = false
  }

  pointerMove(x: number, y: number, pointer: number): void {
    if (this.pointer !== pointer || !this.canBrowse) {
      return
    }

    const dx = x - this.startX
    const dy = y - this.startY

    if (!this.horizontal) {
      if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx)) {
        this.pointer = -1

        return
      }

      if (Math.abs(dx) <= 16 || Math.abs(dx) <= Math.abs(dy)) {
        return
      }

      this.horizontal = true
      this.stopForBrowse()
    }

    this.dragX = Math.max(-screenWidth, Math.min(screenWidth, dx))
  }

  pointerUp(pointer: number): void {
    if (this.pointer !== pointer) {
      return
    }

    this.pointer = -1
    if (this.canBrowse && this.horizontal && Math.abs(this.dragX) >= 64) {
      const direction = this.dragX < 0 ? 1 : -1

      this.characterIndex =
        (this.characterIndex + direction + characters.length) % characters.length
      // The revealed neighbor becomes the center without moving on release.
      this.dragX += direction * screenWidth
    }
  }

  claimSelection(resetPosition: boolean): Character {
    this.pointer = -1
    this.horizontal = false
    if (resetPosition) {
      this.dragX = 0
    }

    return this.character
  }
}

const carousel = new CarouselStore()

export default carousel
