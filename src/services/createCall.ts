import { Display } from '@geastack/core'
import type { VideoFraming } from './VideoBridge.ts'
import type { AvatarCall } from './types.ts'
import { videoBridge } from './createVideoBridge.ts'
import { BridgeCall } from './BridgeCall.ts'

export function createCall(framing?: VideoFraming): AvatarCall {
  videoBridge.assertConfigured()

  return new BridgeCall(videoBridge, framing, Display.width === 368 && Display.height === 448)
}
