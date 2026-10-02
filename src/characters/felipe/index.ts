import portrait from './images/source.jpg'
import type { Character } from '../types.ts'

const felipe: Character = {
  id: 'felipe',
  name: 'Felipe',
  agentId: process.env.FELIPE_LEMONSLICE_AGENT_ID,
  speech: {
    provider: 'elevenlabs',
    agentId: process.env.FELIPE_ELEVENLABS_AGENT_ID,
    modelId: 'eleven_flash_v2',
    voiceId: 'IKne3meq5aSn9XLyUdCD',
    voiceName: 'Charlie',
  },
  portrait,
  description: 'Felipe, an imaginative blue plush artist wearing a black beret',
  background: '#000000',
  portraitFit: 'contain',
  portraitPosition: 'center',
  videoFit: 'contain',
}

export default felipe
