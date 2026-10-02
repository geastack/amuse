import { Component } from '@geastack/core'
import { screenWidth, screenHeight } from '../services/display.ts'
import './LoadingIndicator.css'

export default class LoadingIndicator extends Component {
  template() {
    return (
      <div
        class="loading"
        role="status"
        aria-label="Connecting"
        style={{ top: Math.round(screenHeight * 0.44), left: (screenWidth - 84) / 2 }}
      >
        <span class="dot" />
        <span class="dot second" />
        <span class="dot third" />
      </div>
    )
  }
}
