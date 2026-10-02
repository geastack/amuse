import portrait from './images/source.jpg'
import type { Character } from '../types.ts'

const jojo: Character = {
  id: 'jojo',
  name: 'Jojo',
  agentId: process.env.JOJO_LEMONSLICE_AGENT_ID,
  speech: {
    provider: 'elevenlabs',
    agentId: process.env.JOJO_ELEVENLABS_AGENT_ID,
    modelId: 'eleven_flash_v2',
    voiceId: 'FGY2WhTYpPnrIDTdsKH5',
    voiceName: 'Laura',
  },
  portrait,
  description: 'Jojo, a lively pink plush heart with round black sunglasses',
  background: '#000000',
  portraitFit: 'contain',
  portraitPosition: 'center',
  videoFit: 'contain',
}

export default jojo
