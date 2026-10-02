import { Component } from '@geastack/core'
import { screenWidth } from '../services/display.ts'
import carousel from '../stores/CarouselStore.ts'
import session from '../stores/ConversationStore.ts'
import './ConversationControls.css'

export default class ConversationControls extends Component {
  async toggle(): Promise<void> {
    if (!carousel.ready || session.phase === 'closing') {
      return
    }

    // A button action claims the current selection and cancels any unfinished drag.
    const character = carousel.claimSelection(!session.active)

    await session.toggle(character)
  }

  template() {
    return (
      <div
        class="controls"
        style={{
          left: Math.round(screenWidth * 0.10244),
          width: Math.round(screenWidth * 0.79268),
        }}
      >
        {session.message && (
          <div
            class="message"
            role="status"
            style={{ maxWidth: Math.round(screenWidth * 0.79268) }}
          >
            {session.message}
          </div>
        )}
        <button
          class="connect"
          style={{ width: Math.round(screenWidth * 0.79268) }}
          disabled={!carousel.ready || session.phase === 'closing'}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerMove={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={() => this.toggle()}
        >
          {session.buttonLabel}
        </button>
      </div>
    )
  }
}
