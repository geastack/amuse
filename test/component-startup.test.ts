import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function mount(name: string, bindings: Record<string, unknown>) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source.slice(source.indexOf(`class ${name}`)), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText
  const context = vm.createContext({ Component: class {}, ...bindings })

  vm.runInContext(`${compiled};this.view = new ${name}()`, context)

  return context.view as { onAfterRender(): void }
}

test('carousel prepares portraits once across renders and reports preparation failures', async () => {
  for (const fail of [false, true]) {
    const carousel = { ready: false }
    const session = { message: '' }
    let preparations = 0
    const view = mount('PortraitCarousel', {
      carousel,
      session,
      async preparePortraits() {
        preparations++
        if (fail) {
          throw new Error('Decode failed')
        }
      },
    })

    view.onAfterRender()
    view.onAfterRender()
    await new Promise<void>((resolve) => setImmediate(resolve))
    view.onAfterRender()
    assert.equal(preparations, 1)
    assert.equal(carousel.ready, !fail)
    assert.equal(session.message, fail ? 'Could not prepare character portraits.' : '')
  }
})

test('video attaches when its node becomes available and never reattaches during renders', () => {
  const element = {}
  const attached: unknown[] = []
  let available = false
  const view = mount('AvatarVideo', {
    document: { getElementById: () => (available ? element : null) },
    VideoPlayer: class {
      constructor(readonly element: unknown) {}
    },
    conversation: { attach: (player: { element: unknown }) => attached.push(player.element) },
  })

  view.onAfterRender()
  assert.equal(attached.length, 0)
  available = true
  view.onAfterRender()
  view.onAfterRender()
  assert.deepEqual(attached, [element])
})
