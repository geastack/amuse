import { Component } from '@geastack/core'
import { screenWidth, screenHeight } from '../services/display.ts'
import carousel from '../stores/CarouselStore.ts'
import session from '../stores/ConversationStore.ts'
import PortraitCarousel from './PortraitCarousel.tsx'
import AvatarVideo from './AvatarVideo.tsx'
import LoadingIndicator from './LoadingIndicator.tsx'
import ConversationControls from './ConversationControls.tsx'
import './App.css'

export default class App extends Component {
  template() {
    return (
      <div
        class="avatar-screen"
        style={{
          width: screenWidth,
          height: screenHeight,
          backgroundColor: carousel.character.background,
        }}
        onPointerDown={(event) =>
          carousel.pointerDown(event.clientX, event.clientY, event.pointerId)
        }
        onPointerMove={(event) =>
          carousel.pointerMove(event.clientX, event.clientY, event.pointerId)
        }
        onPointerUp={(event) => carousel.pointerUp(event.pointerId)}
        onKeyDown={(event) => {
          if (event.keyCode === 37) {
            carousel.select(-1)
          } else if (event.keyCode === 39) {
            carousel.select(1)
          }
        }}
      >
        <PortraitCarousel />
        <AvatarVideo />
        {(!carousel.ready || session.loading) && <LoadingIndicator />}
        <ConversationControls />
      </div>
    )
  }
}
