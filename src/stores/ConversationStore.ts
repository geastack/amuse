import { Store } from '@geastack/core'
import { createCall } from '../services/createCall.ts'
import { Conversation } from '../services/Conversation.ts'
import { RoomApi } from '../services/RoomApi.ts'
import { videoBridge } from '../services/createVideoBridge.ts'
import type { Phase } from '../services/types.ts'
import { characters } from '../characters/index.ts'
import type { Character } from '../characters/types.ts'

class ConversationStore extends Store {
  phase: Phase = 'idle'
  message = ''
  videoReady = false

  get active(): boolean {
    return this.phase !== 'idle' && this.phase !== 'error'
  }

  get loading(): boolean {
    return this.phase === 'connecting'
  }

  get buttonLabel(): string {
    if (this.phase === 'closing') {
      return 'Stopping...'
    }

    return this.phase === 'cleanup' ? 'Retry Stop' : this.active ? 'Stop' : 'Start'
  }

  async toggle(character: Character): Promise<void> {
    if (this.phase === 'closing') {
      return
    }

    if (this.active) {
      await this.stop()
    } else {
      await conversation.start(character.agentId, character.name, {
        fit: character.videoFit === 'contain' ? 'contain' : 'cover',
        background: character.background,
      })
    }
  }

  async stop(): Promise<void> {
    await conversation.stop()
  }
}

const session = new ConversationStore()

export const conversation = new Conversation({
  videoBridge,
  createCall,
  api: new RoomApi(),
  agentId: characters[0].agentId,
  agentName: characters[0].name,
  onChange: (phase, message) => {
    session.phase = phase
    session.message = message
  },
  onVideo: (ready) => {
    session.videoReady = ready
  },
})

export default session
