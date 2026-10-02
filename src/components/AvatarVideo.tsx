import { Component } from '@geastack/core'
import type { HTMLVideoElement } from '@geastack/core'
import { screenWidth, screenHeight } from '../services/display.ts'
import { VideoPlayer } from '../services/Playback.ts'
import carousel from '../stores/CarouselStore.ts'
import session, { conversation } from '../stores/ConversationStore.ts'
import './AvatarVideo.css'

export default class AvatarVideo extends Component {
  private attached = false

  onAfterRender(): void {
    if (this.attached) {
      return
    }

    const video = document.getElementById('avatar-video') as HTMLVideoElement | null

    if (video) {
      conversation.attach(new VideoPlayer(video))
      this.attached = true
    }
  }

  template() {
    return (
      <video
        id="avatar-video"
        class={session.videoReady ? 'avatar-video ready' : 'avatar-video'}
        autoPlay
        playsInline
        muted
        style={{
          width: screenWidth,
          height: screenHeight,
          backgroundColor: carousel.character.background,
        }}
      />
    )
  }
}
