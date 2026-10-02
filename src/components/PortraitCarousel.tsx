import { Component } from '@geastack/core'
import { screenWidth, screenHeight } from '../services/display.ts'
import { preparePortraits, portraitSource } from '../services/portraits.ts'
import carousel from '../stores/CarouselStore.ts'
import session from '../stores/ConversationStore.ts'
import './PortraitCarousel.css'

export default class PortraitCarousel extends Component {
  private preparing = false

  onAfterRender(): void {
    if (!this.preparing) {
      this.preparing = true
      void this.prepare()
    }
  }

  private async prepare(): Promise<void> {
    try {
      await preparePortraits()
      carousel.ready = true
    } catch {
      session.message = 'Could not prepare character portraits.'
    }
  }

  template() {
    return (
      <div class="portrait-carousel" style={{ width: screenWidth, height: screenHeight }}>
        <img
          id="previous"
          class={session.videoReady ? 'portrait hidden' : 'portrait'}
          src={portraitSource(carousel.previousCharacter)}
          alt={carousel.previousCharacter.description}
          style={{
            left: carousel.dragX - screenWidth,
            backgroundColor: carousel.previousCharacter.background,
            width: screenWidth,
            height: screenHeight,
          }}
        />
        <img
          id="portrait"
          class={session.videoReady ? 'portrait hidden' : 'portrait'}
          src={portraitSource(carousel.character)}
          alt={carousel.character.description}
          style={{
            left: carousel.dragX,
            backgroundColor: carousel.character.background,
            width: screenWidth,
            height: screenHeight,
          }}
        />

        <img
          id="next"
          class={session.videoReady ? 'portrait hidden' : 'portrait'}
          src={portraitSource(carousel.nextCharacter)}
          alt={carousel.nextCharacter.description}
          style={{
            left: carousel.dragX + screenWidth,
            backgroundColor: carousel.nextCharacter.background,
            width: screenWidth,
            height: screenHeight,
          }}
        />
        <div
          class={session.videoReady || session.message ? 'cover-titles hidden' : 'cover-titles'}
          style={{ width: screenWidth, height: screenHeight }}
        >
          <div
            class="cover-name"
            style={{ left: carousel.dragX - screenWidth, width: screenWidth }}
          >
            <div class="name">{carousel.previousCharacter.name}</div>
          </div>
          <div class="cover-name" style={{ left: carousel.dragX, width: screenWidth }}>
            <div class="name" role="status" aria-live="polite">
              {carousel.character.name}
            </div>
          </div>
          <div
            class="cover-name"
            style={{ left: carousel.dragX + screenWidth, width: screenWidth }}
          >
            <div class="name">{carousel.nextCharacter.name}</div>
          </div>
        </div>
      </div>
    )
  }
}
