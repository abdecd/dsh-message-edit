import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import test from 'node:test'

const require = createRequire(import.meta.url)
function source(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { value = next; for (const fn of listeners) fn() },
    get size() { return listeners.size },
  }
}
const timeline = { sessionId: 'source', messages: [], retryableTurns: [], versions: [], undoStack: [], redoSessionIds: [] }

async function clientFixture(next, options = {}) {
  const requests = []
  let loaded
  const externals = []
  let publishChild = () => {}
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { loaded = value } } },
    AbortController, setTimeout, clearTimeout, console,
    fetch: async (url, request) => {
      requests.push({ url, ...request })
      if (request.method === 'POST') publishChild()
      return new Response(JSON.stringify(request.method === 'POST' ? { sessionId: 'child', queuedTurns: 1 } : timeline), { status: 200 })
    },
  }
  vm.runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), sandbox)
  assert.equal(loaded.id, 'dsh-message-edit')
  const plugin = loaded.factory(id => { externals.push(id); return require(id) })
  const eventSource = source({ revision: 0 })
  const sessionSource = source({ running: false })
  const list = source({ byId: options.childInitiallyListed === false ? { source: {} } : { source: {}, child: { parentId: 'source' } } })
  let childScheduled = false
  publishChild = () => {
    if (childScheduled || options.childPublishedAfterMs === undefined) return
    childScheduled = true
    setTimeout(() => list.set({ byId: { ...list.getSnapshot().byId, child: { parentId: 'source' } } }), options.childPublishedAfterMs)
  }
  const projection = source({ next })
  const binding = {
    eventSource,
    session: {
      projections: { faceOf: () => projection },
      getSnapshot: () => sessionSource.getSnapshot(),
      subscribe: fn => sessionSource.subscribe(fn),
    },
  }
  const opened = []
  const legacyOpened = []
  const entries = []
  const effects = []
  plugin.apply({
    sessions: {
      list,
      binding: () => binding,
      refresh: async () => {},
      ...(options.disableLegacyOpen ? {} : { open: id => legacyOpened.push(id) }),
    },
    slots: { register: entry => entries.push(entry) },
    on() {},
    get(name) {
      if (name === 'uiWorkspace') {
        if (options.disableWorkspaceNavigation) return undefined
        return {
          openSession: id => opened.push(id),
        }
      }
      if (name !== 'modelDirectories' || options.composerSelection === undefined) return undefined
      return {
        directoryFor: () => ({
          store: { getSnapshot: () => ({ current: options.composerSelection, pending: options.pendingSelection }) },
        }),
      }
    },
    effect(fn) { const dispose = fn(); effects.push(dispose); return async () => dispose() },
  })
  const face = entries[0].inject('source')
  assert.equal(entries[1].inject('source'), face)
  const release = face.acquire()
  return { face, requests, eventSource, sessionSource, list, binding, opened, legacyOpened, externals, release, effects }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 220))

test('built client uses shared store and forwards rc.1 modelSelection.next', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model', reasoningEffort: 'high' })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.reroll(), true)
    assert.deepEqual(JSON.parse(f.requests.find(r => r.method === 'POST').body).route, { provider: 'provider', model: 'model', reasoningEffort: 'high' })
    assert.deepEqual(f.opened, ['child'])
    assert.ok(f.externals.includes('@deepseek-ai/dsh-client-store'))
    assert.ok(f.externals.every(id => !id.includes('dsh-client-runtime')))
  } finally { f.release() }
  assert.equal(f.eventSource.size, 0)
  assert.equal(f.list.size, 0)
})

test('retry forwards the composer selection before durable projection catches up', async () => {
  const f = await clientFixture({ provider: 'history-provider', model: 'history-model', reasoningEffort: 'low' }, {
    composerSelection: { provider: 'composer-provider', model: 'composer-model', reasoningEffort: 'high' },
  })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.retry(1, 'truncate'), true)
    assert.deepEqual(JSON.parse(f.requests.find(r => r.method === 'POST').body).route, {
      provider: 'composer-provider', model: 'composer-model', reasoningEffort: 'high',
    })
  } finally { f.release() }
})

for (const action of ['retry', 'edit']) {
  test(`${action} uses the latest in-flight composer model and effort on each generation`, async () => {
    const options = {
      composerSelection: { provider: 'old', model: 'old-model', reasoningEffort: 'low' },
      pendingSelection: { provider: 'new', model: 'new-model', reasoningEffort: 'high' },
    }
    const f = await clientFixture(options.composerSelection, options)
    const generate = () => action === 'retry'
      ? f.face.retry(1, 'truncate')
      : f.face.edit({ eventSeq: 3, blockIndex: 0 }, 'edited message', 'truncate')
    try {
      f.face.load()
      await settle()
      assert.equal(await generate(), true)
      assert.deepEqual(JSON.parse(f.requests.at(-1).body).route, options.pendingSelection)
      // A later choice without effort must clear the old effort, not inherit it.
      options.pendingSelection = { provider: 'latest', model: 'latest-model' }
      assert.equal(await generate(), true)
      assert.deepEqual(JSON.parse(f.requests.at(-1).body).route, options.pendingSelection)
      // Once the switch has settled, current becomes authoritative again.
      options.composerSelection = options.pendingSelection
      options.pendingSelection = null
      assert.equal(await generate(), true)
      assert.deepEqual(JSON.parse(f.requests.at(-1).body).route, options.composerSelection)
    } finally { f.release() }
  })
}

test('retry waits for delayed session-list publication before reporting success', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' }, {
    childInitiallyListed: false,
    childPublishedAfterMs: 750,
  })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.retry(1, 'truncate'), true)
    assert.deepEqual(f.opened, ['child'])
  } finally { f.release() }
})

test('retry reports a visible failure when its child never reaches the session list', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' }, { childInitiallyListed: false })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.retry(1, 'truncate'), false)
    assert.match(f.face.hooks.messageEdit.getSnapshot().error, /新版本未进入会话列表/)
  } finally { f.release() }
})

test('event-window revisions invalidate timeline and absent effort stays absent', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' })
  try {
    f.face.load()
    await settle()
    const count = f.requests.length
    f.eventSource.set({ revision: 1 })
    await settle()
    assert.equal(f.requests.length, count + 1)
    f.eventSource.set({ revision: 1 })
    await settle()
    assert.equal(f.requests.length, count + 1)
    assert.equal(await f.face.reroll(), true)
    assert.equal('reasoningEffort' in JSON.parse(f.requests.at(-1).body).route, false)
  } finally { f.release() }
})

test('absent composer projection keeps historical-route fallback', async () => {
  const f = await clientFixture(null)
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.reroll(), true)
    assert.equal('route' in JSON.parse(f.requests.at(-1).body), false)
  } finally { f.release() }
})

test('retry posts with historical-route fallback during a transient missing session binding', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' })
  try {
    f.face.load()
    await settle()
    f.binding.session = undefined
    assert.equal(await f.face.retry(7, 'truncate'), true)
    const request = f.requests.find(item => item.method === 'POST')
    assert.deepEqual(JSON.parse(request.body), {
      action: 'retry', sessionId: 'source', turn: 7, cascade: 'truncate',
    })
    assert.deepEqual(f.opened, ['child'])
  } finally { f.release() }
})

test('running session defers revision-triggered timeline refresh until turn finishes', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' })
  try {
    f.face.load()
    await settle()
    const count = f.requests.length

    // Start running
    f.sessionSource.set({ running: true })
    await settle()
    assert.equal(f.requests.length, count)

    // Streaming tokens bump revision repeatedly while running
    f.eventSource.set({ revision: 1 })
    f.eventSource.set({ revision: 2 })
    f.eventSource.set({ revision: 3 })
    await settle()
    // No extra request should have been sent while running
    assert.equal(f.requests.length, count)

    // Turn completes: session is no longer running
    f.sessionSource.set({ running: false })
    await settle()
    // Exactly one refresh request sent after turn finishes
    assert.equal(f.requests.length, count + 1)
  } finally { f.release() }
})

test('background load does not flip status from ready to loading', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' })
  try {
    f.face.load()
    await settle()
    assert.equal(f.face.hooks.messageEdit.getSnapshot().status, 'ready')

    // Trigger background load
    const loadPromise = f.face.load()
    // Status should remain ready, not drop to loading
    assert.equal(f.face.hooks.messageEdit.getSnapshot().status, 'ready')
    await loadPromise
    assert.equal(f.face.hooks.messageEdit.getSnapshot().status, 'ready')
  } finally { f.release() }
})

test('retry before manual load completes automatically loads and executes', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' })
  try {
    // We do not call f.face.load() beforehand, status is 'idle'
    assert.equal(f.face.hooks.messageEdit.getSnapshot().status, 'idle')

    // Calling reroll/retry should auto-load and succeed
    const success = await f.face.reroll()
    assert.equal(success, true)
    assert.deepEqual(f.opened, ['child'])
  } finally { f.release() }
})

test('fork forwards the selected agent preset', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.fork([], undefined, 'standard'), true)
    const request = f.requests.find(item => item.method === 'POST')
    assert.ok(request)
    assert.equal(JSON.parse(request.body).agentPreset, 'standard')
  } finally { f.release() }
})

test('primary navigation prioritizes uiWorkspace.openSession and leaves legacy open unused', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.reroll(), true)
    assert.deepEqual(f.opened, ['child'])
    assert.deepEqual(f.legacyOpened, [])
  } finally { f.release() }
})

test('fallback navigation invokes legacy sessions.open when uiWorkspace is absent', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' }, {
    disableWorkspaceNavigation: true,
  })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.reroll(), true)
    assert.deepEqual(f.opened, [])
    assert.deepEqual(f.legacyOpened, ['child'])
  } finally { f.release() }
})

test('missing navigation returns false and reports visible error when neither uiWorkspace nor sessions.open is available', async () => {
  const f = await clientFixture({ provider: 'provider', model: 'model' }, {
    disableWorkspaceNavigation: true,
    disableLegacyOpen: true,
  })
  try {
    f.face.load()
    await settle()
    assert.equal(await f.face.reroll(), false)
    assert.deepEqual(f.opened, [])
    assert.deepEqual(f.legacyOpened, [])
    assert.match(f.face.hooks.messageEdit.getSnapshot().error, /无法打开/)
  } finally { f.release() }
})

test('target peer and cohort regression: package.json and lockfile contain no old 0.1.x or 0.2.x cohort', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-')) {
      assert.equal(version, '0.3.0-rc.1', `devDependency ${name} should be 0.3.0-rc.1`)
    }
  }
  for (const [name, version] of Object.entries(pkg.peerDependencies ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-')) {
      assert.equal(version, '^0.3.0-rc.1', `peerDependency ${name} should be ^0.3.0-rc.1`)
    }
  }
  const lock = await readFile(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8')
  assert.equal(/@deepseek-ai\/dsh-[^@:\s(]+@[~^]?0\.[12]\./.test(lock), false, 'Lockfile must not contain 0.1.x or 0.2.x DSH packages')
})
