import { parseRoom, parseStatus } from './types.ts'
import type { HostedRoom, HostedStatus, RoomApiClient } from './types.ts'

export class RoomApi implements RoomApiClient {
  private async request(path: string, body?: string): Promise<unknown> {
    const key = process.env.LEMONSLICE_API_KEY

    if (!key) {
      throw new Error('Set LEMONSLICE_API_KEY in .env and rebuild.')
    }

    const request = fetchAsync(`https://lemonslice.com/api/liveai${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
      body,
    })

    if (!request) {
      throw new Error('Could not start the connection request.')
    }

    try {
      while (!fetchReady(request)) {
        await new Promise<void>((resolve) => setTimeout(() => resolve(), 20))
      }

      const response = fetchResult(request)

      if (!response.ok) {
        throw new Error(
          response.status === 402 ? 'Out of credits' : `Connection rejected (${response.status}).`,
        )
      }

      return await response.json()
    } finally {
      fetchRelease(request)
    }
  }

  async create(agentId: string): Promise<HostedRoom> {
    if (!/^agent_[a-zA-Z0-9]+$/.test(agentId)) {
      throw new Error('Set this character’s LemonSlice agent ID in .env and rebuild.')
    }

    return parseRoom(await this.request('/rooms', JSON.stringify({ agent_id: agentId })))
  }

  async status(id: string): Promise<HostedStatus> {
    return parseStatus(await this.request(`/rooms/${encodeURIComponent(id)}`))
  }

  async terminate(id: string): Promise<void> {
    await this.request(
      `/sessions/${encodeURIComponent(id)}/control`,
      JSON.stringify({ event: 'terminate' }),
    )
  }
}
