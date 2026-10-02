import portrait from './images/source.jpg'
import type { Character } from '../types.ts'

const alfred: Character = {
  id: 'alfred',
  name: 'Alfred',
  agentId: process.env.ALFRED_LEMONSLICE_AGENT_ID,
  speech: {
    provider: 'elevenlabs',
    agentId: process.env.ALFRED_ELEVENLABS_AGENT_ID,
    modelId: 'eleven_flash_v2',
    voiceId: 'JBFqnCBsd6RMkjVDRZzb',
    voiceName: 'George',
  },
  portrait,
  description: 'Alfred, a thoughtful yellow plush scholar with glasses and a bow tie',
  background: '#000000',
  portraitFit: 'contain',
  portraitPosition: 'center',
  videoFit: 'contain',
}

export default alfred
