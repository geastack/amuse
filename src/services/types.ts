import type { VideoBridgeClient, VideoFraming } from './VideoBridge.ts'

export type Phase = 'idle' | 'connecting' | 'connected' | 'closing' | 'cleanup' | 'error'

export interface HostedRoom {
  session_id: string
  room_url: string
  token: string
  image_url: string
}

export type SessionStatus = 'QUEUED' | 'ACTIVE' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT'

export interface HostedStatus {
  session_status: SessionStatus
}

export interface RoomApiClient {
  create(agentId: string): Promise<HostedRoom>
  status(sessionId: string): Promise<HostedStatus>
  terminate(sessionId: string): Promise<void>
}

export type ControlMessage =
  { event: 'force-end' } | { event: 'chat-msg'; name: string; message: string }

export type CallEvent = 'app-message' | 'error' | 'left-meeting'

export interface CallEventData {
  data?: unknown
  fromId?: string
}

export interface CallJoinOptions {
  url: string
  token: string
  userName: string
  audioSource: boolean
  videoSource: false
  startAudioOff: boolean
}

/** Hosted bridge transport. */
export interface AvatarCall {
  on(event: CallEvent, listener: (event: CallEventData | undefined) => void): unknown
  join(options: CallJoinOptions): Promise<unknown>
  sendAppMessage(message: ControlMessage, to: string): unknown
  setLocalAudio(enabled: boolean): unknown
  leave(): Promise<unknown>
  destroy(): Promise<unknown>
}

export interface ConversationOptions {
  videoBridge: VideoBridgeClient
  createCall(framing?: VideoFraming): AvatarCall
  api: RoomApiClient
  agentId: string
  agentName?: string
  onChange(phase: Phase, message: string): void
  onVideo(ready: boolean): void
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function parseRoom(value: unknown): HostedRoom {
  if (
    !isRecord(value) ||
    typeof value.session_id !== 'string' ||
    typeof value.room_url !== 'string' ||
    typeof value.token !== 'string' ||
    typeof value.image_url !== 'string'
  ) {
    throw new Error('Invalid hosted room response.')
  }

  if (!/^https:\/\/([a-z0-9-]+)\.daily\.co\/([a-zA-Z0-9_-]+)\/?$/.test(value.room_url)) {
    throw new Error('Expected an HTTPS Daily room URL.')
  }

  return {
    session_id: value.session_id,
    room_url: value.room_url,
    token: value.token,
    image_url: value.image_url,
  }
}

export function parseStatus(value: unknown): HostedStatus {
  if (!isRecord(value)) {
    throw new Error('Invalid session status.')
  }

  const status = value.session_status

  if (
    status !== 'QUEUED' &&
    status !== 'ACTIVE' &&
    status !== 'COMPLETED' &&
    status !== 'FAILED' &&
    status !== 'TIMED_OUT'
  ) {
    throw new Error('Invalid session status.')
  }

  return { session_status: status }
}
