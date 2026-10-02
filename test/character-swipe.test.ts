import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import sharp from 'sharp'

function compileClass(file: string, name: string): string {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const start = source.indexOf(`class ${name}`)
  const end = source.indexOf('\nconst ', start)

  return ts.transpileModule(source.slice(start, end < 0 ? undefined : end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText
}

const carouselSource = compileClass('../src/stores/CarouselStore.ts', 'CarouselStore')
const sessionSource = compileClass('../src/stores/ConversationStore.ts', 'ConversationStore')
const controlsSource = compileClass(
  '../src/components/ConversationControls.tsx',
  'ConversationControls',
)

interface SwipeStore {
  ready: boolean
  characterIndex: number
  dragX: number
  pointer: number
  select(direction: number): void
  tick(): void
  pointerDown(x: number, y: number, pointer: number): void
  pointerMove(x: number, y: number, pointer: number): void
  pointerUp(pointer: number): void
}

interface SessionStore {
  phase: string
  videoReady: boolean
}

function setup(width = 410) {
  const starts: string[] = []
  let stops = 0
  const context = vm.createContext({
    Store: class {},
    Component: class {},
    screenWidth: width,
    characters: ['zuck', 'alfred', 'felipe', 'jojo', 'todd'].map((id) => ({
      name: id,
      agentId: id,
    })),
    conversation: {
      async start(id: string) {
        starts.push(id)
      },
      async stop() {
        stops++
        session.phase = 'closing'
        session.videoReady = false
      },
    },
  })

  vm.runInContext(
    `${carouselSource};${sessionSource};${controlsSource};
    this.carousel = new CarouselStore();this.session = new ConversationStore();
    this.controls = new ConversationControls()`,
    context,
  )
  const store = context.carousel as SwipeStore
  const session = context.session as SessionStore
  const controls = context.controls as { toggle(): Promise<void> }

  store.ready = true

  return {
    store,
    session,
    starts,
    toggle: () => controls.toggle(),
    get stops() {
      return stops
    },
  }
}

function swipe(store: SwipeStore, dx: number, dy = 0) {
  store.pointerDown(200, 180, 1)
  store.pointerMove(200 + dx, 180 + dy, 1)
  store.pointerUp(1)
}

function settle(store: SwipeStore) {
  for (let i = 0; i < 20; i++) {
    store.tick()
  }
}

test('release preserves both visible image positions, then follows Maestro settling', () => {
  const { store } = setup()

  store.pointerDown(280, 200, 1)
  store.pointerMove(170, 205, 1)
  assert.equal(store.dragX, -110)
  assert.equal(store.characterIndex, 0)
  const revealedNeighborPosition = store.dragX + 410
  const outgoingPosition = store.dragX

  store.pointerUp(1)
  assert.equal(store.characterIndex, 1)
  assert.equal(store.dragX, revealedNeighborPosition)
  assert.equal(store.dragX - 410, outgoingPosition)
  store.tick()
  assert.equal(store.dragX, 165)
  store.tick()
  assert.equal(store.dragX, 91)
  settle(store)
  assert.equal(store.dragX, 0)
})

test('short drags ease back and reject a new gesture until settled', () => {
  const { store } = setup()

  swipe(store, 45)
  assert.equal(store.characterIndex, 0)
  assert.equal(store.dragX, 45)
  store.pointerDown(200, 180, 2)
  assert.equal(store.pointer, -1)
  store.tick()
  assert.equal(store.dragX, 25)
  settle(store)
  assert.equal(store.dragX, 0)
  swipe(store, 60, 100)
  assert.equal(store.characterIndex, 0)
  assert.equal(store.dragX, 0)
})

test('wraparound and continuity use the actual AMOLED width in both directions', () => {
  const { store } = setup(368)

  swipe(store, 100)
  assert.equal(store.characterIndex, 4)
  assert.equal(store.dragX, -268)
  settle(store)
  swipe(store, -100)
  assert.equal(store.characterIndex, 0)
  assert.equal(store.dragX, 268)
  settle(store)
  for (let expected = 1; expected <= 5; expected++) {
    swipe(store, -100)
    assert.equal(store.characterIndex, expected % 5)
    settle(store)
  }
})

test('preload and a second pointer cannot change selection', () => {
  const { store } = setup()

  store.ready = false
  swipe(store, -100)
  assert.equal(store.characterIndex, 0)
  store.ready = true
  store.pointerDown(200, 180, 1)
  store.pointerMove(80, 180, 2)
  store.pointerUp(2)
  assert.equal(store.dragX, 0)
  assert.equal(store.pointer, 1)
  store.pointerUp(1)
})

test('a horizontal swipe stops connecting or connected calls immediately and keeps dragging', async () => {
  for (const phase of ['connecting', 'connected']) {
    const run = setup(368)
    const { store, starts, session, toggle } = run

    session.phase = phase
    session.videoReady = true
    store.pointerDown(280, 200, 1)
    store.tick()
    store.pointerMove(270, 202, 1)
    assert.equal(run.stops, 0)
    store.pointerMove(250, 202, 1)
    assert.equal(run.stops, 1)
    assert.equal(session.phase, 'closing')
    assert.equal(session.videoReady, false)
    assert.equal(store.pointer, 1)
    store.tick()
    store.pointerMove(170, 202, 1)
    assert.equal(run.stops, 1)
    store.pointerUp(1)
    assert.equal(store.characterIndex, 1)
    assert.equal(store.dragX, 258)
    await toggle()
    assert.deepEqual(starts, [])
    session.phase = 'idle'
    settle(store)
    await toggle()
    assert.deepEqual(starts, ['alfred'])
  }
})

test('taps and vertical movement leave the current conversation running', () => {
  const run = setup()

  run.session.phase = 'connected'
  run.store.pointerDown(200, 180, 1)
  run.store.pointerUp(1)
  swipe(run.store, 30, 90)
  assert.equal(run.stops, 0)
  assert.equal(run.session.phase, 'connected')
  assert.equal(run.store.characterIndex, 0)
})

test('keyboard character navigation also stops the current conversation', () => {
  const run = setup()

  run.session.phase = 'connected'
  run.store.select(-1)
  assert.equal(run.stops, 1)
  assert.equal(run.store.characterIndex, 4)
})

test('browsing during Stop preserves the pending drag; Start claims the settled selection', async () => {
  const { store, starts, session, toggle } = setup()

  session.phase = 'closing'
  store.pointerDown(200, 180, 1)
  store.pointerMove(80, 180, 1)
  session.phase = 'idle'
  store.tick()
  assert.equal(store.dragX, -120)
  store.pointerUp(1)
  assert.equal(store.characterIndex, 1)
  assert.equal(store.dragX, 290)
  await toggle()
  assert.deepEqual(starts, ['alfred'])
  assert.equal(store.dragX, 0)
})

test('button clicks remain usable after an interrupted carousel gesture', async () => {
  const run = setup()

  run.store.pointerDown(200, 180, 1)
  await run.toggle()
  assert.deepEqual(run.starts, ['zuck'])
  assert.equal(run.store.pointer, -1)
  run.session.phase = 'connected'
  run.store.pointerDown(200, 180, 2)
  await run.toggle()
  assert.equal(run.stops, 1)
  assert.equal(run.store.pointer, -1)
})

test('every native portrait is display-sized, opaque, and fits the five-image PSRAM budget', async () => {
  for (const [width, height] of [
    [368, 448],
    [410, 502],
  ]) {
    for (const id of ['zuck', 'alfred', 'felipe', 'jojo', 'todd']) {
      const file = new URL(
        `../src/characters/${id}/images/${width}x${height}/portrait.jpg`,
        import.meta.url,
      )
      const metadata = await sharp(readFileSync(file)).metadata()

      assert.equal(metadata.width, width)
      assert.equal(metadata.height, height)
      assert.equal(metadata.hasAlpha, false)
      if (id !== 'zuck') {
        const { data } = await sharp(readFileSync(file)).raw().toBuffer({ resolveWithObject: true })

        assert.deepEqual(Array.from(data.subarray(0, 3)), [0, 0, 0])
      }
    }

    assert.ok(width * height * 2 * 5 < 2.1 * 1024 * 1024)
  }
})

test('native preload warms every portrait without taking over the mounted display', async () => {
  const portraitSource = readFileSync(
    new URL('../src/services/portraits.ts', import.meta.url),
    'utf8',
  )
  const preload = ts.transpileModule(
    portraitSource.replace(/^import .*$/gm, '').replace(/^export /gm, ''),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText
  const loaded: string[] = []
  const warmed: string[] = []
  const context = vm.createContext({
    Display: {
      width: 368,
      height: 448,
      get ctx() {
        throw new Error('Display.ctx would clear the mounted UI')
      },
    },
    characters: ['zuck', 'alfred', 'felipe', 'jojo', 'todd'].map((id) => ({ id })),
    loadAssetImage(path: string) {
      loaded.push(path)

      return {
        width: 368,
        height: 448,
        decode() {
          warmed.push(path)

          return true
        },
      }
    },
    document: {
      createElement() {
        throw new Error('Preload should not create UI nodes')
      },
    },
  })

  await vm.runInContext(`${preload};preparePortraits()`, context)
  assert.deepEqual(
    loaded,
    ['zuck', 'alfred', 'felipe', 'jojo', 'todd'].map(
      (id) => `src/characters/${id}/images/368x448/portrait.jpg`,
    ),
  )
  assert.deepEqual(warmed, loaded)
  context.loadAssetImage = () => ({ width: 368, height: 448, decode: () => false })
  await assert.rejects(vm.runInContext('preparePortraits()', context), /Could not decode/)
})
