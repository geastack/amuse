// Native Gea entry: the shared implementation supports both boards.
import { Display } from '@geastack/core'
import { runAudioLab } from '../../src/experiment/main.tsx'

Display.setFrameRate(15)
runAudioLab()
