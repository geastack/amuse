export interface Character {
  id: string
  name: string
  agentId: string
  speech?: {
    provider: 'elevenlabs'
    agentId: string
    modelId: 'eleven_flash_v2'
    voiceId: string
    voiceName: string
  }
  portrait: string
  description: string
  background: string
  portraitFit: 'cover' | 'contain'
  portraitPosition: string
  videoFit: 'none' | 'contain'
}
