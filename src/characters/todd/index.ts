import portrait from './images/source.jpg'
import type { Character } from '../types.ts'

const todd: Character = {
  id: 'todd',
  name: 'Todd',
  agentId: process.env.TODD_LEMONSLICE_AGENT_ID,
  speech: {
    provider: 'elevenlabs',
    agentId: process.env.TODD_ELEVENLABS_AGENT_ID,
    modelId: 'eleven_flash_v2',
    voiceId: 'bIHbv24MWmeRgasZH58o',
    voiceName: 'Will',
  },
  portrait,
  description: 'Todd, an easygoing lime-green plush frog with a black bow tie',
  background: '#000000',
  portraitFit: 'contain',
  portraitPosition: 'center',
  videoFit: 'contain',
}

export default todd
