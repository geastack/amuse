import zuck from './zuck/index.ts'
import alfred from './alfred/index.ts'
import felipe from './felipe/index.ts'
import jojo from './jojo/index.ts'
import todd from './todd/index.ts'
import type { Character } from './types.ts'

// Explicit imports let the native compiler include every character.
// Add a character folder here to include it in the circular swipe order.
export const characters: readonly Character[] = [zuck, alfred, felipe, jojo, todd]
