import { Display, loadAssetImage } from '@geastack/core'
import { characters } from '../characters/index.ts'
import type { Character } from '../characters/types.ts'

export function portraitSource(character: Character): string {
  return `src/characters/${character.id}/images/${Display.width}x${Display.height}/portrait.jpg`
}

export async function preparePortraits(): Promise<void> {
  for (const character of characters) {
    const image = loadAssetImage(portraitSource(character))

    if (image.width !== Display.width || image.height !== Display.height) {
      throw new Error('Missing display-sized character portrait.')
    }

    // Warm the shared pixels directly. Display.ctx would replace the mounted UI.
    if (!image.decode()) {
      throw new Error('Could not decode character portrait.')
    }
  }
}
