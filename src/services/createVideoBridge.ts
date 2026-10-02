import { Display } from '@geastack/core'
import { VideoBridge } from './VideoBridge.ts'

const url = process.env.VIDEO_BRIDGE_URL
const token = process.env.VIDEO_BRIDGE_TOKEN

export const videoBridge = new VideoBridge(url ?? '', token ?? '', Display.width, Display.height)
