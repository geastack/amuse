import portrait from './images/source.jpg'
import type { Character } from '../types.ts'

const zuck: Character = {
  id: 'zuck',
  name: 'Zuck',
  agentId: process.env.ZUCK_LEMONSLICE_AGENT_ID,
  portrait,
  description: 'Zuck, a cartoon parody',
  background: '#000000',
  portraitFit: 'contain',
  portraitPosition: 'center',
  videoFit: 'contain',
}

export default zuck
