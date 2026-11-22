// Geastack injects keys declared in .env.example as strings, defaulting to '' when unset.
declare const process: {
  readonly env: {
    readonly LEMONSLICE_API_KEY: string
    readonly ALFRED_LEMONSLICE_AGENT_ID: string
    readonly ALFRED_ELEVENLABS_AGENT_ID: string
    readonly FELIPE_LEMONSLICE_AGENT_ID: string
    readonly FELIPE_ELEVENLABS_AGENT_ID: string
    readonly JOJO_LEMONSLICE_AGENT_ID: string
    readonly JOJO_ELEVENLABS_AGENT_ID: string
    readonly TODD_LEMONSLICE_AGENT_ID: string
    readonly TODD_ELEVENLABS_AGENT_ID: string
    readonly ZUCK_LEMONSLICE_AGENT_ID: string
    readonly ZUCK_ELEVENLABS_AGENT_ID: string
    readonly AGENT_CHARACTER?: string
    readonly VIDEO_BRIDGE_URL?: string
    readonly VIDEO_BRIDGE_TOKEN?: string
  }
}

declare module '*.jpg' {
  const url: string

  export default url
}

declare module '*.png' {
  const url: string

  export default url
}
