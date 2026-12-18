import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import * as messageEdit from '../index.mjs'

test('retry resolves the durable event mapping rather than a rendered turn position', () => {
  // A chat renderer may recycle a DOM seat showing turn 99, but an injected
  // button bound to event 11 must retry the timeline's turn 1 instead.
  const messages = [
    { eventSeq: 11, kind: 'user', turn: 1 },
    { eventSeq: 12, kind: 'user', turn: 99 },
  ]
  assert.equal(messageEdit.retryTurnForEvent(messages, 11), 1)
  assert.equal(messageEdit.retryTurnForEvent(messages, 12), 99)
  assert.equal(messageEdit.retryTurnForEvent(messages, 404), undefined)
})

test('fork preserves the committed worktree directory without changing workspace membership', async () => {
  const sourceEvents = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 2,
      data: { id: 'user', role: 'user', content: [{ type: 'text', text: 'question' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message', seq: 2, time: 3,
      data: { turn: 1, step: 1, message: { id: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'answer' }], source: { kind: 'model', provider: 'provider', model: 'model' } } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'working-directory/change', seq: 4, time: 5, data: { cwd: '/project/.agents/worktrees/dsh-old' } },
  ]
  const sourceSession = {
    id: 'source-worktree',
    header: { id: 'source-worktree', version: 4, createdAt: 1, cwd: '/project' },
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'provider', model: 'model' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const attached = ['source-worktree']
  const workspace = {
    id: 'workspace-project',
    path: '/project',
    sessionIds: attached,
    attachSession: async id => { if (!attached.includes(id)) attached.push(id) },
    detachSession: async id => { const index = attached.indexOf(id); if (index !== -1) attached.splice(index, 1) },
  }
  let routeHandler
  let created
  const childSession = {
    id: 'child-worktree',
    header: { id: 'child-worktree', version: 4, createdAt: 2 },
    snapshotEvents: () => created?.seed ?? [],
  }
  messageEdit.apply({
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        childSession.header.cwd = options.meta.cwd
        childSession.header.parentSession = options.meta.parentSession
        return { agent: { session: childSession, followup() {} }, dispose: async () => {} }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [workspace] },
    get: name => name === 'workingDirectory'
      ? { get: () => '/project/.agents/worktrees/dsh-current' }
      : undefined,
  })

  let status
  let body
  await routeHandler({
    method: 'POST', url: '/message-edit', headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify({
        action: 'fork',
        sessionId: sourceSession.id,
        rows: [
          { kind: 'user', text: 'question', sourceEventSeq: 1, sourceBlockIndex: 0 },
          { kind: 'assistant.response', text: 'answer', sourceEventSeq: 2, sourceBlockIndex: 0 },
        ],
      })))
      if (event === 'end') queueMicrotask(listener)
    },
  }, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })

  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(created.meta.cwd, '/project', 'workspace validation must use the project path')
  assert.equal(created.meta.parentSession, sourceSession.id)
  assert.equal(attached.includes(body.sessionId), true, 'child remains attached to its source workspace')
  const directoryEvent = created.seed.findLast(event => event.type === 'working-directory/change')
  assert.deepEqual(directoryEvent?.data, { cwd: '/project/.agents/worktrees/dsh-current' })
  assert.ok(directoryEvent.seq > created.seed.findLast(event => event.type === 'turn/end').seq,
    'current directory boundary must follow reconstructed rows')
})

for (const action of ['retry', 'reroll', 'edit']) test(`${action} preserves the inherited cut and queues exactly one new input`, async () => {
  const user = {
    id: 'user-1',
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
  }
  const events = [
    // A seeded source can retain a prior user selection before the retry cut.
    { type: 'model/selection', seq: 0, time: 0, data: { provider: 'old-provider', model: 'old-model', reasoningEffort: 'low' } },
    { type: 'agent/inbox/spliced', seq: 1, time: 1, data: { target: 'next-turn', start: 0, inserted: [user] } },
    { type: 'turn/start', seq: 2, time: 2, data: { turn: 1 } },
    { type: 'user/message', seq: 3, time: 3, data: user, surfaceOp: 'append' },
    { type: 'request/header', seq: 4, time: 4, data: { header: { config: { provider: 'provider', model: 'model' } } } },
    {
      type: 'assistant/message', seq: 5, time: 5,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'old' }], source: { kind: 'model', provider: 'provider', model: 'model' } } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 6, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  let routeHandler
  let created
  const followups = []
  const original = structuredClone(events)
  const sourceSession = {
    id: 'source',
    header: { id: 'source', version: 4, createdAt: 1, cwd: '/tmp', isSeeded: true, delegationDepth: 0 },
    snapshotEvents: () => events,
  }
  const sourceAgent = {
    session: sourceSession,
    model: { current: () => ({ provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high' }) },
    options: { provider: 'provider', model: 'model' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child',
    header: { id: 'child', version: 3, createdAt: 2 },
    events: [],
    append(type, data) {
      this.events.push({ type, data })
    },
    snapshotEvents() { return this.events },
  }
  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: childSession,
            followup: message => followups.push(message),
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }
  messageEdit.apply(ctx)
  const request = {
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify({
        action, sessionId: 'source', turn: 1, cascade: 'truncate',
        eventSeq: 3, blockIndex: 0, text: 'edited',
        route: action === 'reroll' ? undefined : { provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high' },
      })))
      if (event === 'end') queueMicrotask(listener)
    },
  }
  let status
  let body
  await routeHandler(request, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(created.agentOptions, {
    provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high',
  })
  assert.ok(Array.isArray(created.seed))
  assert.equal(created.meta.isSeeded, true)
  assert.equal(created.inheritedEventCount, 1)
  assert.equal(created.seed[0].type, 'model/selection')
  assert.equal(created.seed[0].data.model, 'old-model')
  assert.equal(created.seed[1].type, 'session/end-seed', 'Child must mark the end of its exact inherited prefix')
  assert.equal(created.seed[1].data.inherited, true)
  assert.equal(created.seed[1].seq, created.inheritedEventCount)
  assert.equal(created.seed.some(event => event.type === 'agent/inbox/spliced'), false)
  const header = {
    id: 'child', version: SESSION_FORMAT_VERSION, createdAt: 2, parentSession: 'source', isSeeded: true, delegationDepth: 0,
  }
  const restore = sessionFormatCatalog.createRestore(
    sessionFormatCatalog.encodeCurrentHeader(header, created.inheritedEventCount),
    { recovery: 'strict', validation: 'current' },
  )
  for (const event of created.seed) restore.decodeRow(sessionFormatCatalog.encodeCurrentEvent(event))
  const reconstructed = restore.finish()
  const own = reconstructed.events.slice(reconstructed.inheritedEventCount)
  assert.equal(reconstructed.inheritedEventCount, 1)
  assert.equal(own[0].type, 'session/end-seed')
  const selections = reconstructed.events.filter(event => event.type === 'model/selection')
  assert.equal(selections.length, 2, 'Keep inherited selection but supersede it in the child suffix')
  assert.deepEqual(selections.at(-1).data, {
    provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high',
  })
  assert.ok(own.includes(selections.at(-1)), 'New selection must survive persistence as a child-owned event')

  assert.equal(created.seed.find(event => event.type === 'message-edit/version')?.ignorable, true)
  assert.equal(followups.length, 1)
  assert.equal(followups[0].content[0].text, action === 'edit' ? 'edited' : 'hello')
  assert.notEqual(followups[0].id, user.id)
  assert.deepEqual(events, original)
  assert.equal(childSession.events.length, 0)
})

test('timeline handles multi-generation lineage with inherited version events', async () => {
  const rootHeader = {
    id: 'session-root',
    version: 0,
    createdAt: 1000,
    isSeeded: false,
  }
  const child1Header = {
    id: 'session-child-1',
    version: 0,
    createdAt: 2000,
    parentSession: 'session-root',
    isSeeded: true,
  }
  const child2Header = {
    id: 'session-child-2',
    version: 0,
    createdAt: 3000,
    parentSession: 'session-child-1',
    isSeeded: true,
  }

  const rootEvents = [
    { type: 'user/message', seq: 0, time: 1010, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
    { type: 'assistant/chunk', seq: 1, time: 1020, data: { text: 'hi' } },
    { type: 'step/end', seq: 2, time: 1030, data: {} },
    { type: 'turn/end', seq: 3, time: 1040, data: {} },
  ]

  const child1Events = [
    ...rootEvents,
    {
      type: 'plugin:message-edit/version',
      ignorable: true,
      seq: 4,
      time: 2010,
      data: {
        schemaVersion: 2,
        effect: {
          id: 'effect-1',
          operation: 'retry',
          cascade: 'truncate',
          targetTurn: 0,
          targetEventSeq: 3,
        },
        inverse: { kind: 'restore-version', sessionId: 'session-root' },
      },
      ignorable: true,
    },
    { type: 'assistant/chunk', seq: 5, time: 2020, data: { text: 'reply 1' } },
    { type: 'step/end', seq: 6, time: 2030, data: {} },
    { type: 'turn/end', seq: 7, time: 2040, data: {} },
  ]

  // Child 2 inherits child 1's events (including seq 4!), and appends its own at seq 8.
  const child2Events = [
    ...child1Events,
    {
      type: 'message-edit/version',
      seq: 8,
      time: 3010,
      data: {
        schemaVersion: 2,
        effect: {
          id: 'effect-2',
          operation: 'retry',
          cascade: 'truncate',
          targetTurn: 0,
          targetEventSeq: 7,
        },
        inverse: { kind: 'restore-version', sessionId: 'session-child-1' },
      },
      ignorable: true,
    },
    { type: 'assistant/chunk', seq: 9, time: 3020, data: { text: 'reply 2' } },
    { type: 'step/end', seq: 10, time: 3030, data: {} },
    { type: 'turn/end', seq: 11, time: 3040, data: {} },
  ]

  const store = {
    'session-root': { events: rootEvents, inheritedEventCount: 0, meta: rootHeader },
    'session-child-1': { events: child1Events, inheritedEventCount: 4, meta: child1Header },
    'session-child-2': { events: child2Events, inheritedEventCount: 8, meta: child2Header },
  }

  let routeHandler
  const ctx = {
    effect: (fn) => fn(),
    webServer: {
      register: (entry) => { routeHandler = entry.handler },
    },
    sessionQuery: {
      traceSession: async (sessionId) => {
        const records = [
          { header: rootHeader, live: false, persisted: true },
          { header: child1Header, live: false, persisted: true },
          { header: child2Header, live: false, persisted: true },
        ]
        return {
          complete: true,
          root: records[0],
          target: records.find(r => r.header.id === sessionId),
          ancestors: sessionId === 'session-child-2' ? [records[1], records[0]] : sessionId === 'session-child-1' ? [records[0]] : [],
          descendants: sessionId === 'session-root' ? [
            { session: records[1], descendants: [{ session: records[2], descendants: [] }] },
          ] : sessionId === 'session-child-1' ? [
            { session: records[2], descendants: [] },
          ] : [],
        }
      },
      readSession: async (sessionId) => {
        const item = store[sessionId]
        return { session: item.meta, inheritedEventCount: item.inheritedEventCount, events: item.events }
      },
    },
    sessions: {
      get: () => undefined,
      list: () => [],
      flush: async () => {},
    },
    workspaceRegistry: {
      list: () => [],
    },
    // RC2 exposes read-only SessionPersistence handles. The timeline must read
    // complete seeded logs through this API rather than sessionQuery.readSession,
    // which still reconstructs them with the snapshot-only constructor.
    get: service => service === 'sessionPersistence' ? {
      open: async sessionId => {
        const item = store[sessionId]
        return {
          inheritedEventCount: item.inheritedEventCount,
          read: async () => ({ events: item.events }),
          close: async () => {},
        }
      },
    } : undefined,
  }

  messageEdit.apply(ctx)

  // Make HTTP request for child-2 timeline
  const req = {
    method: 'GET',
    url: '/message-edit?sessionId=session-child-2',
    headers: { host: '127.0.0.1' },
    on: () => {},
  }
  let responseStatus
  let responseData
  const res = {
    writeHead: (status) => { responseStatus = status },
    end: (data) => { responseData = JSON.parse(data) },
  }

  await routeHandler(req, res)

  assert.equal(responseStatus, 200, `Expected 200, got ${responseStatus}: ${JSON.stringify(responseData)}`)
  assert.equal(responseData.sessionId, 'session-child-2')
  assert.equal(responseData.versions.length, 3)

  // Verify versions
  const v0 = responseData.versions.find(v => v.sessionId === 'session-root')
  const v1 = responseData.versions.find(v => v.sessionId === 'session-child-1')
  const v2 = responseData.versions.find(v => v.sessionId === 'session-child-2')

  assert.ok(v0 && v1 && v2)
  assert.equal(v0.effectId, undefined)
  assert.equal(v1.effectId, 'effect-1')
  assert.equal(v1.operation, 'retry')
  assert.equal(v2.effectId, 'effect-2')
  assert.equal(v2.operation, 'retry')
  assert.equal(v2.current, true)

  // Verify undo stack for child-2
  assert.deepEqual(responseData.undoStack, ['session-child-1', 'session-root'])
})

test('defensive recovery when inheritedEventCount is zero on multi-generation child', async () => {
  const rootHeader = { id: 'session-r', version: 0, createdAt: 100, isSeeded: false }
  const child1Header = { id: 'session-c1', version: 0, createdAt: 200, parentSession: 'session-r', isSeeded: true }
  const child2Header = { id: 'session-c2', version: 0, createdAt: 300, parentSession: 'session-c1', isSeeded: true }

  const rootEvents = [{ type: 'user/message', seq: 0, time: 101, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }]
  const child1Events = [
    ...rootEvents,
    {
      type: 'message-edit/version',
      seq: 1,
      time: 201,
      data: {
        schemaVersion: 2,
        effect: { id: 'e1', operation: 'retry', cascade: 'truncate', targetTurn: 0, targetEventSeq: 0 },
        inverse: { kind: 'restore-version', sessionId: 'session-r' },
      },
      ignorable: true,
    },
  ]
  const child2Events = [
    ...child1Events,
    {
      type: 'message-edit/version',
      seq: 2,
      time: 301,
      data: {
        schemaVersion: 2,
        effect: { id: 'e2', operation: 'retry', cascade: 'truncate', targetTurn: 0, targetEventSeq: 1 },
        inverse: { kind: 'restore-version', sessionId: 'session-c1' },
      },
      ignorable: true,
    },
  ]

  // Simulate missing/zero inheritedEventCount
  const store = {
    'session-r': { events: rootEvents, inheritedEventCount: 0, meta: rootHeader },
    'session-c1': { events: child1Events, inheritedEventCount: 0, meta: child1Header },
    'session-c2': { events: child2Events, inheritedEventCount: 0, meta: child2Header },
  }

  let routeHandler
  const ctx = {
    effect: (fn) => fn(),
    webServer: { register: (entry) => { routeHandler = entry.handler } },
    sessionQuery: {
      traceSession: async (sessionId) => {
        const records = [
          { header: rootHeader, live: false, persisted: true },
          { header: child1Header, live: false, persisted: true },
          { header: child2Header, live: false, persisted: true },
        ]
        return {
          complete: true,
          root: records[0],
          target: records.find(r => r.header.id === sessionId),
          ancestors: sessionId === 'session-c2' ? [records[1], records[0]] : [records[0]],
          descendants: sessionId === 'session-r' ? [
            { session: records[1], descendants: [{ session: records[2], descendants: [] }] },
          ] : sessionId === 'session-c1' ? [
            { session: records[2], descendants: [] },
          ] : [],
        }
      },
      readSession: async (sessionId) => {
        const item = store[sessionId]
        return { session: item.meta, inheritedEventCount: item.inheritedEventCount, events: item.events }
      },
    },
    sessions: { get: () => undefined, list: () => [], flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const req = { method: 'GET', url: '/message-edit?sessionId=session-c2', headers: { host: '127.0.0.1' }, on: () => {} }
  let responseStatus
  let responseData
  const res = {
    writeHead: (status) => { responseStatus = status },
    end: (data) => { responseData = JSON.parse(data) },
  }

  await routeHandler(req, res)
  assert.equal(responseStatus, 200, `Expected 200 even with 0 inheritedEventCount, got ${responseStatus}: ${JSON.stringify(responseData)}`)
  const v2 = responseData.versions.find(v => v.sessionId === 'session-c2')
  assert.equal(v2.effectId, 'e2')
})

test('rejects session when it genuinely has multiple own version events matching parent', async () => {
  const rootHeader = { id: 'session-r', version: 0, createdAt: 100, isSeeded: false }
  const childHeader = { id: 'session-c', version: 0, createdAt: 200, parentSession: 'session-r', isSeeded: true }

  const rootEvents = [{ type: 'user/message', seq: 0, time: 101, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }]
  const childEvents = [
    ...rootEvents,
    {
      type: 'message-edit/version',
      seq: 1,
      time: 201,
      data: {
        schemaVersion: 2,
        effect: { id: 'e1', operation: 'retry', cascade: 'truncate', targetTurn: 0, targetEventSeq: 0 },
        inverse: { kind: 'restore-version', sessionId: 'session-r' },
      },
      ignorable: true,
    },
    {
      type: 'message-edit/version',
      seq: 2,
      time: 202,
      data: {
        schemaVersion: 2,
        effect: { id: 'e2', operation: 'retry', cascade: 'truncate', targetTurn: 0, targetEventSeq: 0 },
        inverse: { kind: 'restore-version', sessionId: 'session-r' },
      },
      ignorable: true,
    },
  ]

  const store = {
    'session-r': { events: rootEvents, inheritedEventCount: 0, meta: rootHeader },
    'session-c': { events: childEvents, inheritedEventCount: 1, meta: childHeader },
  }

  let routeHandler
  const ctx = {
    effect: (fn) => fn(),
    webServer: { register: (entry) => { routeHandler = entry.handler } },
    sessionQuery: {
      traceSession: async (sessionId) => {
        const records = [
          { header: rootHeader, live: false, persisted: true },
          { header: childHeader, live: false, persisted: true },
        ]
        return {
          complete: true,
          root: records[0],
          target: records.find(r => r.header.id === sessionId),
          ancestors: [records[0]],
          descendants: sessionId === 'session-r' ? [{ session: records[1], descendants: [] }] : [],
        }
      },
      readSession: async (sessionId) => {
        const item = store[sessionId]
        return { session: item.meta, inheritedEventCount: item.inheritedEventCount, events: item.events }
      },
    },
    sessions: { get: () => undefined, list: () => [], flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const req = { method: 'GET', url: '/message-edit?sessionId=session-c', headers: { host: '127.0.0.1' }, on: () => {} }
  let responseStatus
  let responseData
  const res = {
    writeHead: (status) => { responseStatus = status },
    end: (data) => { responseData = JSON.parse(data) },
  }

  await routeHandler(req, res)
  assert.equal(responseStatus, 409)
  assert.match(responseData.error, /包含多个自身版本效果/)
})

test('timeline correctly identifies compaction node and extracts clean summary text and token stats', async () => {
  const compactionHeader = { id: 'session-cmp', version: 3, createdAt: 100 }
  const compactionEvents = [
    { type: 'turn/start', seq: 0, time: 101, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 102,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hello 1' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'request/header', seq: 2, time: 103, data: { header: { config: { provider: 'test-p', model: 'test-m' } } } },
    {
      type: 'assistant/message', seq: 3, time: 104,
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 4, time: 105, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'compaction/start', seq: 5, time: 106,
      data: { compactionId: 'cmp-123', turn: null },
    },
    {
      type: 'compaction/summary', seq: 6, time: 107,
      data: {
        compactionId: 'cmp-123',
        summary: [{ type: 'text', text: 'Clean summary of earlier conversation.' }],
        shadowedRange: { start: 1, end: 3 },
        shadowedSeqs: [1, 3],
        shadowedTokenCount: 150,
        provider: 'test-p',
        model: 'test-m',
      },
    },
    {
      type: 'user/message', seq: 7, time: 108,
      data: {
        id: 'u-cmp',
        role: 'user',
        content: [{ type: 'text', text: 'This is an automatically generated checkpoint...\n\n<summary>\nClean summary of earlier conversation.\n</summary>' }],
        source: { kind: 'plugin', plugin: 'compact', compactionId: 'cmp-123' },
      },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
      sourceEventSeqs: [5, 6, 1, 3],
    },
    {
      type: 'compaction/end', seq: 8, time: 109,
      data: { compactionId: 'cmp-123', turn: null },
    },
    { type: 'turn/start', seq: 9, time: 110, data: { turn: 2 } },
    {
      type: 'user/message', seq: 10, time: 111,
      data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Hello 2' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message', seq: 11, time: 112,
      data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'Reply 2' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 12, time: 113, data: { turn: 2, reason: { kind: 'completed' } } },
  ]

  let routeHandler
  const ctx = {
    effect: (fn) => fn(),
    webServer: { register: (entry) => { routeHandler = entry.handler } },
    sessionQuery: {
      traceSession: async () => ({
        complete: true,
        root: { header: compactionHeader, live: false, persisted: true },
        target: { header: compactionHeader, live: false, persisted: true },
        ancestors: [],
        descendants: [],
      }),
      readSession: async () => ({
        session: compactionHeader,
        inheritedEventCount: 0,
        events: compactionEvents,
      }),
    },
    sessions: { get: () => undefined, list: () => [], flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const req = { method: 'GET', url: '/message-edit?sessionId=session-cmp', headers: { host: '127.0.0.1' }, on: () => {} }
  let responseStatus
  let responseData
  const res = {
    writeHead: (status) => { responseStatus = status },
    end: (data) => { responseData = JSON.parse(data) },
  }

  await routeHandler(req, res)
  assert.equal(responseStatus, 200)

  const kinds = responseData.messages.map(m => m.kind)
  assert.deepEqual(kinds, ['user', 'assistant.response', 'compaction', 'user', 'assistant.response'])

  const compactionMsg = responseData.messages.find(m => m.kind === 'compaction')
  assert.ok(compactionMsg, 'Compaction message block should exist')
  assert.equal(compactionMsg.text, 'Clean summary of earlier conversation.')
  assert.equal(compactionMsg.compactionId, 'cmp-123')
  assert.equal(compactionMsg.shadowedItemCount, 2)
  assert.equal(compactionMsg.shadowedTokenCount, 150)
  assert.equal(compactionMsg.turn, 1, 'Manual compaction after turn 1 should stay with turn 1')

  const retryable = responseData.retryableTurns
  assert.equal(retryable.length, 2)
  assert.equal(retryable[0].turn, 1)
  assert.equal(retryable[1].turn, 2)
})

test('fork correctly handles compaction nodes and properly shadows prior surface nodes', async () => {
  const sourceHeader = { id: 'source-fork-cmp', version: 3, createdAt: 1, cwd: '/tmp' }
  const sourceEvents = [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 11,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Old prompt' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'request/header', seq: 2, time: 12, data: { header: { config: { provider: 'test-p', model: 'test-m' } } } },
    {
      type: 'assistant/message', seq: 3, time: 13,
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Old reply' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 4, time: 14, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'compaction/start', seq: 5, time: 15,
      data: { compactionId: 'cmp-orig', turn: 1 },
    },
    {
      type: 'compaction/summary', seq: 6, time: 16,
      data: {
        compactionId: 'cmp-orig',
        summary: [{ type: 'text', text: 'Original summary' }],
        shadowedRange: { start: 1, end: 3 },
        shadowedSeqs: [1, 3],
        shadowedTokenCount: 100,
        provider: 'test-p',
        model: 'test-m',
      },
    },
    {
      type: 'user/message', seq: 7, time: 17,
      data: {
        id: 'u-cmp',
        role: 'user',
        content: [{ type: 'text', text: 'This is an automatically generated checkpoint...\n\n<summary>\nOriginal summary\n</summary>' }],
        source: { kind: 'plugin', plugin: 'compact', compactionId: 'cmp-orig' },
      },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
      sourceEventSeqs: [5, 6, 1, 3],
    },
    {
      type: 'compaction/end', seq: 8, time: 18,
      data: { compactionId: 'cmp-orig', turn: 1 },
    },
  ]

  let routeHandler
  let created
  const followups = []
  const sourceSession = {
    id: 'source-fork-cmp',
    header: sourceHeader,
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'test-p', model: 'test-m' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child-fork-cmp',
    header: { id: 'child-fork-cmp', version: 3, createdAt: 20 },
    events: [],
    snapshotEvents() { return this.events },
  }

  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: childSession,
            followup: message => followups.push(message),
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const forkPayload = {
    action: 'fork',
    sessionId: 'source-fork-cmp',
    rows: [
      { kind: 'user', text: 'Old prompt', sourceEventSeq: 1 },
      { kind: 'assistant.response', text: 'Old reply', sourceEventSeq: 3 },
      { kind: 'compaction', text: 'Edited summary text', compactionId: 'cmp-orig', sourceEventSeq: 7 },
      { kind: 'user', text: 'New prompt after compaction' },
    ],
  }

  const req = {
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify(forkPayload)))
      if (event === 'end') queueMicrotask(listener)
    },
  }

  let status
  let body
  await routeHandler(req, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })

  assert.equal(status, 200, JSON.stringify(body))
  assert.ok(created, 'Child agent should be created')

  // Check seed events
  const seed = created.seed
  const seedTypes = seed.map(e => e.type)
  assert.ok(seedTypes.includes('compaction/start'), 'Seed should include compaction/start')
  assert.ok(seedTypes.includes('compaction/summary'), 'Seed should include compaction/summary')
  assert.ok(seedTypes.includes('compaction/end'), 'Seed should include compaction/end')

  // Verify the compaction user/message has replace surfaceOp
  const cmpUserEvent = seed.find(e => e.type === 'user/message' && e.data.source?.plugin === 'compact')
  assert.ok(cmpUserEvent, 'Compaction checkpoint user/message should exist in seed')
  assert.equal(typeof cmpUserEvent.surfaceOp, 'object')
  assert.equal(cmpUserEvent.surfaceOp.op, 'replace')
  assert.ok(cmpUserEvent.data.content[0].text.includes('Edited summary text'))

  // Verify trailing user is queued as followup
  assert.equal(followups.length, 1)
  assert.equal(followups[0].content[0].text, 'New prompt after compaction')
})

test('edit operation on compaction node updates summary and rebuilds compaction', async () => {
  const sourceHeader = { id: 'source-edit-cmp', version: 3, createdAt: 1, cwd: '/tmp' }
  const sourceEvents = [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 11,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Old prompt' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'request/header', seq: 2, time: 12, data: { header: { config: { provider: 'test-p', model: 'test-m' } } } },
    {
      type: 'assistant/message', seq: 3, time: 13,
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Old reply' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 4, time: 14, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'compaction/start', seq: 5, time: 15,
      data: { compactionId: 'cmp-orig', turn: 1 },
    },
    {
      type: 'compaction/summary', seq: 6, time: 16,
      data: {
        compactionId: 'cmp-orig',
        summary: [{ type: 'text', text: 'Original summary' }],
        shadowedRange: { start: 1, end: 3 },
        shadowedSeqs: [1, 3],
        shadowedTokenCount: 100,
        provider: 'test-p',
        model: 'test-m',
      },
    },
    {
      type: 'user/message', seq: 7, time: 17,
      data: {
        id: 'u-cmp',
        role: 'user',
        content: [{ type: 'text', text: 'This is an automatically generated checkpoint...\n\n<summary>\nOriginal summary\n</summary>' }],
        source: { kind: 'plugin', plugin: 'compact', compactionId: 'cmp-orig' },
      },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
      sourceEventSeqs: [5, 6, 1, 3],
    },
    {
      type: 'compaction/end', seq: 8, time: 18,
      data: { compactionId: 'cmp-orig', turn: 1 },
    },
    { type: 'turn/start', seq: 9, time: 19, data: { turn: 2 } },
    {
      type: 'user/message', seq: 10, time: 20,
      data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Followup prompt' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 11, time: 21, data: { turn: 2, reason: { kind: 'completed' } } },
  ]

  let routeHandler
  let created
  const followups = []
  const sourceSession = {
    id: 'source-edit-cmp',
    header: sourceHeader,
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'test-p', model: 'test-m' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child-edit-cmp',
    header: { id: 'child-edit-cmp', version: 3, createdAt: 30 },
    events: [],
    snapshotEvents() { return this.events },
  }

  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: childSession,
            followup: message => followups.push(message),
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const editPayload = {
    action: 'edit',
    sessionId: 'source-edit-cmp',
    eventSeq: 7,
    blockIndex: 0,
    text: 'Newly revised summary',
    cascade: 'preserve',
  }

  const req = {
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify(editPayload)))
      if (event === 'end') queueMicrotask(listener)
    },
  }

  let status
  let body
  await routeHandler(req, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })

  assert.equal(status, 200, JSON.stringify(body))
  assert.ok(created, 'Child agent should be created')

  // Verify version effect metadata
  const versionEvent = created.seed.find(e => e.type === 'message-edit/version')
  assert.ok(versionEvent)
  assert.equal(versionEvent.data.effect.blockKind, 'compaction')
  assert.equal(versionEvent.data.effect.before, 'Original summary')
  assert.equal(versionEvent.data.effect.after, 'Newly revised summary')

  // Verify downstream user was preserved
  assert.equal(followups.length, 1)
  assert.equal(followups[0].content[0].text, 'Followup prompt')
})

test('compaction replacement includes intermediate system messages in sourceEventSeqs and satisfies foldSurface', async () => {
  const sourceHeader = { id: 'source-edit-sys-cmp', version: 3, createdAt: 1, cwd: '/tmp' }
  const sourceEvents = [
    {
      type: 'system/message', seq: 0, time: 9,
      data: { turn: 0, step: 0, message: { id: 'sys0', role: 'system', content: [{ type: 'text', text: 'System head' }] } },
      surfaceOp: 'append',
    },
    { type: 'turn/start', seq: 1, time: 10, data: { turn: 1 } },
    {
      type: 'user/message', seq: 2, time: 11,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Prompt 1' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'request/header', seq: 3, time: 12, data: { header: { config: { provider: 'test-p', model: 'test-m' } } } },
    {
      type: 'assistant/message', seq: 4, time: 13,
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    {
      type: 'system/message', seq: 5, time: 14,
      data: { turn: 1, step: 2, message: { id: 'sys-mid-1', role: 'system', content: [{ type: 'text', text: 'Intermediate system prompt 1 (like 160)' }] } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 6, time: 15, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 7, time: 16, data: { turn: 2 } },
    {
      type: 'user/message', seq: 8, time: 17,
      data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Prompt 2' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message', seq: 9, time: 18,
      data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'Reply 2' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    {
      type: 'system/message', seq: 10, time: 19,
      data: { turn: 2, step: 2, message: { id: 'sys-mid-2', role: 'system', content: [{ type: 'text', text: 'Intermediate system prompt 2 (like 251)' }] } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 11, time: 20, data: { turn: 2, reason: { kind: 'completed' } } },
    {
      type: 'compaction/start', seq: 12, time: 21,
      data: { compactionId: 'cmp-sys', turn: 2 },
    },
    {
      type: 'compaction/summary', seq: 13, time: 22,
      data: {
        compactionId: 'cmp-sys',
        summary: [{ type: 'text', text: 'Summary of turns 1 and 2' }],
        shadowedRange: { start: 2, end: 10 },
        shadowedSeqs: [2, 4, 5, 8, 9, 10],
        shadowedTokenCount: 200,
        provider: 'test-p',
        model: 'test-m',
      },
    },
    {
      type: 'user/message', seq: 14, time: 23,
      data: {
        id: 'u-cmp',
        role: 'user',
        content: [{ type: 'text', text: 'This is an automatically generated checkpoint...\n\n<summary>\nSummary of turns 1 and 2\n</summary>' }],
        source: { kind: 'plugin', plugin: 'compact', compactionId: 'cmp-sys' },
      },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 10 },
      sourceEventSeqs: [12, 13, 2, 4, 5, 8, 9, 10],
    },
    {
      type: 'compaction/end', seq: 15, time: 24,
      data: { compactionId: 'cmp-sys', turn: 2 },
    },
  ]

  let routeHandler
  let created
  const followups = []
  const sourceSession = {
    id: 'source-edit-sys-cmp',
    header: sourceHeader,
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'test-p', model: 'test-m' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child-edit-sys-cmp',
    header: { id: 'child-edit-sys-cmp', version: 3, createdAt: 30 },
    events: [],
    snapshotEvents() { return this.events },
  }

  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: childSession,
            followup: message => followups.push(message),
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const editPayload = {
    action: 'edit',
    sessionId: 'source-edit-sys-cmp',
    eventSeq: 14,
    blockIndex: 0,
    text: 'Updated summary of turns 1 and 2',
    cascade: 'preserve',
  }

  const req = {
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify(editPayload)))
      if (event === 'end') queueMicrotask(listener)
    },
  }

  let status
  let body
  await routeHandler(req, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })

  assert.equal(status, 200, JSON.stringify(body))
  assert.ok(created, 'Child agent should be created')

  // Find the compaction user message in the seed
  const cmpEvent = created.seed.find(e => e.type === 'user/message' && e.data.source?.plugin === 'compact')
  assert.ok(cmpEvent, 'Compaction user message must exist')
  assert.equal(cmpEvent.surfaceOp.op, 'replace')
  assert.equal(cmpEvent.surfaceOp.startSeq, 2)
  assert.equal(cmpEvent.surfaceOp.endSeq, 10)

  // Verify intermediate system messages 5 and 10 are INCLUDED in sourceEventSeqs
  assert.ok(cmpEvent.sourceEventSeqs.includes(5), 'sourceEventSeqs must include intermediate system message at seq 5')
  assert.ok(cmpEvent.sourceEventSeqs.includes(10), 'sourceEventSeqs must include intermediate system message at seq 10')
  // Surface node 0 (system head) must NOT be shadowed
  assert.ok(!cmpEvent.sourceEventSeqs.includes(0), 'System head node 0 must not be shadowed')

  // Verify the entire seed folds cleanly without surface validation errors
  const folded = foldSurface(created.seed)
  assert.deepEqual(folded.nodes, [0, cmpEvent.seq], 'Surface should consist of system head and the replacement compaction node')
})

test('fork with compaction and intermediate system messages satisfies foldSurface', async () => {
  const sourceHeader = { id: 'source-fork-sys-cmp', version: 3, createdAt: 1, cwd: '/tmp' }
  const sourceEvents = [
    {
      type: 'system/message', seq: 0, time: 9,
      data: { turn: 0, step: 0, message: { id: 'sys0', role: 'system', content: [{ type: 'text', text: 'System head' }] } },
      surfaceOp: 'append',
    },
    { type: 'turn/start', seq: 1, time: 10, data: { turn: 1 } },
    {
      type: 'user/message', seq: 2, time: 11,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Prompt 1' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'request/header', seq: 3, time: 12, data: { header: { config: { provider: 'test-p', model: 'test-m' } } } },
    {
      type: 'assistant/message', seq: 4, time: 13,
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    {
      type: 'system/message', seq: 5, time: 14,
      data: { turn: 1, step: 2, message: { id: 'sys-mid-1', role: 'system', content: [{ type: 'text', text: 'Intermediate system prompt 1' }] } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 6, time: 15, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'compaction/start', seq: 7, time: 21,
      data: { compactionId: 'cmp-sys', turn: 1 },
    },
    {
      type: 'compaction/summary', seq: 8, time: 22,
      data: {
        compactionId: 'cmp-sys',
        summary: [{ type: 'text', text: 'Summary' }],
        shadowedRange: { start: 2, end: 5 },
        shadowedSeqs: [2, 4, 5],
        shadowedTokenCount: 100,
        provider: 'test-p',
        model: 'test-m',
      },
    },
    {
      type: 'user/message', seq: 9, time: 23,
      data: {
        id: 'u-cmp',
        role: 'user',
        content: [{ type: 'text', text: 'This is an automatically generated checkpoint...\n\n<summary>\nSummary\n</summary>' }],
        source: { kind: 'plugin', plugin: 'compact', compactionId: 'cmp-sys' },
      },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 5 },
      sourceEventSeqs: [7, 8, 2, 4, 5],
    },
    {
      type: 'compaction/end', seq: 10, time: 24,
      data: { compactionId: 'cmp-sys', turn: 1 },
    },
  ]

  let routeHandler
  let created
  const followups = []
  const sourceSession = {
    id: 'source-fork-sys-cmp',
    header: sourceHeader,
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'test-p', model: 'test-m' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child-fork-sys-cmp',
    header: { id: 'child-fork-sys-cmp', version: 3, createdAt: 30 },
    events: [],
    snapshotEvents() { return this.events },
  }

  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: childSession,
            followup: message => followups.push(message),
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const forkPayload = {
    action: 'fork',
    sessionId: 'source-fork-sys-cmp',
    rows: [
      { kind: 'user', text: 'Prompt 1', sourceEventSeq: 2 },
      { kind: 'assistant.response', text: 'Reply 1', sourceEventSeq: 4 },
      { kind: 'system', text: 'Intermediate system prompt 1', sourceEventSeq: 5 },
      { kind: 'compaction', text: 'Forked summary', compactionId: 'cmp-sys', sourceEventSeq: 9 },
      { kind: 'user', text: 'New prompt after fork' },
    ],
  }

  const req = {
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify(forkPayload)))
      if (event === 'end') queueMicrotask(listener)
    },
  }

  let status
  let body
  await routeHandler(req, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })

  assert.equal(status, 200, JSON.stringify(body))
  assert.ok(created, 'Child agent should be created')

  // Find compaction user message in seed
  const cmpEvent = created.seed.find(e => e.type === 'user/message' && e.data.source?.plugin === 'compact')
  assert.ok(cmpEvent, 'Compaction user message must exist')

  // Verify foldSurface succeeds on created.seed
  const folded = foldSurface(created.seed)
  assert.ok(folded.nodes.includes(cmpEvent.seq))
})



test('fork omits unedited head system prompt and old tools to allow target preset dynamic injection', async () => {
  const sourceHeader = { id: 'source-preset-fork', version: 3, createdAt: 1, cwd: '/tmp', agentPreset: 'old-preset' }
  const sourceEvents = [
    {
      type: 'system/message', seq: 0, time: 9,
      data: { turn: 0, step: 0, message: { id: 'sys0', role: 'system', content: [{ type: 'text', text: 'Old Preset Prompt' }] } },
      surfaceOp: 'append',
    },
    { type: 'turn/start', seq: 1, time: 10, data: { turn: 1 } },
    {
      type: 'user/message', seq: 2, time: 11,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    {
      type: 'request/header', seq: 3, time: 12,
      data: { header: { config: { provider: 'test-p', model: 'test-m' }, tools: [{ name: 'old_tool', description: 'old tool', parameters: {} }] } },
    },
    {
      type: 'assistant/message', seq: 4, time: 13,
      data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Hi!' }], source: { kind: 'model', provider: 'test-p', model: 'test-m' } } },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 5, time: 14, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  let routeHandler
  let created
  const mountedPresets = []
  const sourceSession = {
    id: 'source-preset-fork',
    header: sourceHeader,
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'test-p', model: 'test-m' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child-preset-fork',
    header: { id: 'child-preset-fork', version: 3, createdAt: 30 },
    events: [],
    snapshotEvents() { return this.events },
  }

  const mockPresets = {
    resolve: async (id) => ({ id }),
    mount: async (agentCtx, id) => { mountedPresets.push(id) },
  }

  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        if (options.setup) await options.setup({ on(name) { assert.equal(name, 'agent/pre-step'); return () => {} } })
        return {
          agent: {
            session: childSession,
            followup: () => {},
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: (service) => service === 'agentPresets' ? mockPresets : undefined,
  }

  messageEdit.apply(ctx)

  const forkPayload = {
    action: 'fork',
    sessionId: 'source-preset-fork',
    agentPreset: 'new-custom-preset',
    rows: [
      { kind: 'system', text: 'Old Preset Prompt', sourceEventSeq: 0 },
      { kind: 'user', text: 'Hello', sourceEventSeq: 2 },
      { kind: 'assistant.response', text: 'Hi!', sourceEventSeq: 4 },
      { kind: 'user', text: 'Next question' },
    ],
  }

  const req = {
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify(forkPayload)))
      if (event === 'end') queueMicrotask(listener)
    },
  }

  let status
  let body
  await routeHandler(req, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })

  assert.equal(status, 200, JSON.stringify(body))
  assert.ok(created, 'Child agent should be created')
  assert.equal(created.meta.agentPreset, 'new-custom-preset', 'Child meta must have new agent preset')
  assert.deepEqual(mountedPresets, ['new-custom-preset'], 'Child agent setup must mount the new agent preset')

  // Verify seed does NOT bake the source head system prompt text: the target
  // preset injects its own prompt into the seed's empty head node at runtime,
  // so the node exists but stays empty until the first step fills it in place.
  const seedSystemEvents = created.seed.filter(e => e.type === 'system/message')
  assert.equal(seedSystemEvents.length, 1, 'Seed must carry exactly one system head node')
  assert.equal(seedSystemEvents[0].data.message.content.length, 0, 'Seed head system node must stay empty')

  // The system prompt must head the surface and the log must open turn 1, or
  // the harness's cold reader refuses the whole artifact (see
  // "turn/start does not open the expected turn" and
  // "system/message requires a protected first surface head").
  const foldedSeed = foldSurface(created.seed)
  assert.equal(foldedSeed.nodes[0], seedSystemEvents[0].seq, 'Seed system head must be surface node 0')
  const firstTurnStart = created.seed.find(e => e.type === 'turn/start')
  assert.equal(firstTurnStart.data.turn, 1, 'Seed must open turn 1')

  // Verify seed header does NOT contain old tools
  const seedHeaderEvents = created.seed.filter(e => e.type === 'request/header')
  for (const h of seedHeaderEvents) {
    assert.equal(h.data.header.tools, undefined, 'Seed header must not hardcode old tools')
  }

  // Verify user and assistant messages are preserved
  const seedUserEvents = created.seed.filter(e => e.type === 'user/message')
  assert.equal(seedUserEvents.length, 1)
  assert.equal(seedUserEvents[0].data.content[0].text, 'Hello')

  const seedAssistantEvents = created.seed.filter(e => e.type === 'assistant/message')
  assert.equal(seedAssistantEvents.length, 1)
  assert.equal(seedAssistantEvents[0].data.message.content[0].text, 'Hi!')
})


test('timeline and fork handle pruned tool results without duplicating them or corrupting surface tool-pairing', async () => {
  const sourceHeader = { id: 'source-pruned-fork', version: 4, createdAt: 1, cwd: '/tmp' }
  const sourceEvents = [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 11,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Run tool' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'request/header', seq: 2, time: 12, data: { header: { config: { provider: 'test-p', model: 'test-m' } } } },
    {
      type: 'assistant/message', seq: 3, time: 13,
      data: {
        turn: 1, step: 1,
        message: {
          id: 'a1', role: 'assistant',
          content: [
            { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"cmd":"echo 1"}' },
          ],
          source: { kind: 'model', provider: 'test-p', model: 'test-m' },
        },
      },
      surfaceOp: 'append',
    },
    {
      type: 'tool/call', seq: 4, time: 14,
      data: { turn: 1, step: 1, callId: 'call_1', name: 'bash', arguments: '{"cmd":"echo 1"}' },
    },
    {
      type: 'tool/result', seq: 5, time: 15,
      data: {
        turn: 1, step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'call_1' },
          content: [{ type: 'text', text: 'Original unpruned huge output' }],
        },
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 6, time: 16, data: { turn: 1, step: 1 } },
    {
      type: 'compaction/prune', seq: 7, time: 17,
      data: {
        shadowedRange: { start: 5, end: 5 },
        shadowedSeqs: [5],
        shadowedTokenCount: 50,
      },
    },
    {
      type: 'tool/result', seq: 8, time: 18,
      data: {
        turn: 1, step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'call_1' },
          content: [{ type: 'text', text: 'Pruned output' }],
        },
      },
      sourceEventSeqs: [5],
      surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 },
    },
    { type: 'turn/end', seq: 9, time: 19, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  let routeHandler
  let created
  const sourceSession = {
    id: 'source-pruned-fork',
    header: sourceHeader,
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'test-p', model: 'test-m' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child-pruned-fork',
    header: { id: 'child-pruned-fork', version: 4, createdAt: 30 },
    events: [],
    snapshotEvents() { return this.events },
  }

  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    sessionQuery: {
      traceSession: async () => ({
        complete: true,
        root: { header: sourceHeader, live: false, persisted: true },
        target: { header: sourceHeader, live: false, persisted: true },
        ancestors: [],
        descendants: [],
      }),
      readSession: async () => ({
        session: sourceHeader,
        inheritedEventCount: 0,
        events: sourceEvents,
      }),
    },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: childSession,
            followup: () => {},
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { get: () => undefined, list: () => [], flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  // 1. Verify timeline only contains the pruned result (seq 8), not seq 5
  let responseStatus
  let responseData
  const getReq = { method: 'GET', url: '/message-edit?sessionId=source-pruned-fork', headers: { host: '127.0.0.1' }, on: () => {} }
  await routeHandler(getReq, {
    writeHead: status => { responseStatus = status },
    end: data => { responseData = JSON.parse(data) },
  })
  assert.equal(responseStatus, 200)
  const toolResults = responseData.messages.filter(m => m.kind === 'tool.result')
  assert.equal(toolResults.length, 1, 'Timeline must contain only one tool.result block for call_1')
  assert.equal(toolResults[0].eventSeq, 8, 'Timeline must keep the latest replacement tool.result')
  assert.equal(toolResults[0].text, 'Pruned output')

  // 2. Forking with draft rows (even if duplicate rows are accidentally passed)
  const forkPayload = {
    action: 'fork',
    sessionId: 'source-pruned-fork',
    rows: [
      { kind: 'user', text: 'Run tool', sourceEventSeq: 1 },
      { kind: 'tool.call', text: '{"cmd":"echo 1"}', toolName: 'bash', callId: 'call_1', sourceEventSeq: 3, sourceBlockIndex: 0 },
      { kind: 'tool.result', text: 'Pruned output', callId: 'call_1', sourceEventSeq: 8 },
      // Duplicate row to test defensive filtering
      { kind: 'tool.result', text: 'Duplicate output', callId: 'call_1', sourceEventSeq: 5 },
      { kind: 'user', text: 'Next question' },
    ],
  }

  const postReq = {
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify(forkPayload)))
      if (event === 'end') queueMicrotask(listener)
    },
  }

  let postStatus
  let postBody
  await routeHandler(postReq, {
    writeHead: val => { postStatus = val },
    end: val => { postBody = JSON.parse(val) },
  })

  assert.equal(postStatus, 200, JSON.stringify(postBody))
  assert.ok(created)

  // Verify surface of seed has balanced tool calls and tool results
  const seedSurface = foldSurface(created.seed)
  const seedEvents = created.seed
  let inProgressToolCalls = 0
  for (const seq of seedSurface.nodes) {
    const ev = seedEvents[seq] ?? seedEvents.find(e => e.seq === seq)
    if (ev.type === 'assistant/message') {
      inProgressToolCalls += ev.data.message.content.filter(b => b.type === 'tool-call').length
    } else if (ev.type === 'tool/result') {
      inProgressToolCalls -= 1
      assert.ok(inProgressToolCalls >= 0, `tool/result at surface seq ${seq} has no matching tool-call`)
    }
  }
  assert.equal(inProgressToolCalls, 0, 'Tool calls must be completely answered on the surface')
  const seedToolResults = seedEvents.filter(e => e.type === 'tool/result')
  assert.equal(seedToolResults.length, 1, 'Only one tool/result event should be emitted in seed')
})

test('fork keeps later pruned tool results paired with their own calls', async () => {
  const sourceHeader = { id: 'source-pruned-late-fork', version: 4, createdAt: 1, cwd: '/tmp' }
  const assistant = (id, step, text, call) => ({
    type: 'assistant/message',
    seq: id,
    time: 10 + id,
    data: {
      turn: 1,
      step,
      message: {
        id: `a${id}`,
        role: 'assistant',
        content: [
          { type: 'reasoning', text: `thinking ${step}` },
          ...(call !== undefined
            ? [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }]
            : [{ type: 'text', text }]),
        ],
        source: { kind: 'model', provider: 'test-p', model: 'test-m' },
      },
    },
    surfaceOp: 'append',
  })
  const toolResult = (seq, turn, step, callId, text, extra = {}) => ({
    type: 'tool/result',
    seq,
    time: 10 + seq,
    data: {
      turn,
      step,
      message: {
        id: `r${seq}`,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text }],
        isError: false,
      },
    },
    ...extra,
  })
  const sourceEvents = [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 11,
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Run both tools' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'request/header', seq: 2, time: 12, data: { header: { config: { provider: 'test-p', model: 'test-m' } } } },
    assistant(3, 1, 'first', { id: 'call_1', name: 'bash', arguments: '{"cmd":"one"}' }),
    { type: 'tool/call', seq: 4, time: 14, data: { turn: 1, step: 1, callId: 'call_1', name: 'bash', arguments: '{"cmd":"one"}' } },
    toolResult(5, 1, 1, 'call_1', 'Original output one', { surfaceOp: 'append', sourceEventSeqs: [4] }),
    { type: 'step/end', seq: 6, time: 16, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 7, time: 17, data: { turn: 1, step: 2 } },
    assistant(8, 2, 'second', { id: 'call_2', name: 'bash', arguments: '{"cmd":"two"}' }),
    { type: 'tool/call', seq: 9, time: 19, data: { turn: 1, step: 2, callId: 'call_2', name: 'bash', arguments: '{"cmd":"two"}' } },
    toolResult(10, 1, 2, 'call_2', 'Original output two', { surfaceOp: 'append', sourceEventSeqs: [9] }),
    { type: 'step/end', seq: 11, time: 21, data: { turn: 1, step: 2 } },
    // Replacements are committed after later steps, like compaction/prune at pre-step.
    {
      type: 'compaction/prune', seq: 12, time: 22,
      data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 40 },
    },
    toolResult(13, 1, 1, 'call_1', 'Pruned output one', {
      surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 },
      sourceEventSeqs: [5],
    }),
    { type: 'step/start', seq: 14, time: 24, data: { turn: 1, step: 3 } },
    assistant(15, 3, 'third'),
    { type: 'step/end', seq: 16, time: 26, data: { turn: 1, step: 3 } },
    {
      type: 'compaction/prune', seq: 17, time: 27,
      data: { shadowedRange: { start: 10, end: 10 }, shadowedSeqs: [10], shadowedTokenCount: 40 },
    },
    toolResult(18, 1, 2, 'call_2', 'Pruned output two', {
      surfaceOp: { op: 'replace', startSeq: 10, endSeq: 10 },
      sourceEventSeqs: [10],
    }),
    { type: 'turn/end', seq: 19, time: 29, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  let routeHandler
  let created
  const sourceSession = {
    id: 'source-pruned-late-fork',
    header: sourceHeader,
    snapshotEvents: () => sourceEvents,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'test-p', model: 'test-m' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: 'child-pruned-late-fork',
    header: { id: 'child-pruned-late-fork', version: 4, createdAt: 30 },
    events: [],
    snapshotEvents() { return this.events },
  }

  messageEdit.apply({
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    sessionQuery: {
      traceSession: async () => ({
        complete: true,
        root: { header: sourceHeader, live: false, persisted: true },
        target: { header: sourceHeader, live: false, persisted: true },
        ancestors: [],
        descendants: [],
      }),
      readSession: async () => ({
        session: sourceHeader,
        inheritedEventCount: 0,
        events: sourceEvents,
      }),
    },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: { session: childSession, followup: () => {} },
          dispose: async () => {},
        }
      },
    },
    sessions: { get: () => undefined, list: () => [], flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  })

  const request = (method, url, body) => {
    const req = {
      method, url, headers: { host: '127.0.0.1' }, on() {},
    }
    if (body !== undefined) {
      req.on = (event, listener) => {
        if (event === 'data') listener(Buffer.from(JSON.stringify(body)))
        if (event === 'end') queueMicrotask(listener)
      }
    }
    return new Promise((resolve, reject) => {
      let status
      const res = {
        writeHead: value => { status = value },
        end: data => resolve({ status, data: data ? JSON.parse(data) : undefined }),
      }
      Promise.resolve(routeHandler(req, res)).catch(reject)
    })
  }

  const getRes = await request('GET', '/message-edit?sessionId=source-pruned-late-fork')
  assert.equal(getRes.status, 200)
  const rows = getRes.data.messages
  const order = rows.map(row => `${row.kind}:${row.callId ?? row.text.slice(0, 12)}`)
  assert.deepEqual(order, [
    'user:Run both too',
    'assistant.reasoning:thinking 1',
    'tool.call:call_1',
    'tool.result:call_1',
    'assistant.reasoning:thinking 2',
    'tool.call:call_2',
    'tool.result:call_2',
    'assistant.reasoning:thinking 3',
    'assistant.response:third',
  ])
  assert.equal(rows[3].text, 'Pruned output one')
  assert.equal(rows[3].eventSeq, 13)
  assert.equal(rows[6].text, 'Pruned output two')
  assert.equal(rows[6].eventSeq, 18)

  const forkRows = rows.map(row => ({
    kind: row.kind,
    text: row.text,
    ...row.toolName ? { toolName: row.toolName } : {},
    ...row.callId ? { callId: row.callId } : {},
    ...row.sourceEventSeq !== undefined ? { sourceEventSeq: row.sourceEventSeq } : {},
    ...row.sourceBlockIndex !== undefined ? { sourceBlockIndex: row.sourceBlockIndex } : {},
  }))
  const postRes = await request('POST', '/message-edit', {
    action: 'fork',
    sessionId: 'source-pruned-late-fork',
    rows: forkRows,
  })
  assert.equal(postRes.status, 200, JSON.stringify(postRes.data))
  assert.ok(created)

  const pending = new Map()
  const resultText = new Map()
  let step = 0
  for (const event of created.seed) {
    if (event.type === 'step/start') step = event.data.step
    if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') pending.set(block.id, step)
      }
    } else if (event.type === 'tool/result') {
      const callId = event.data.message.toolCallId
      assert.equal(pending.get(callId), event.data.step, `tool/result ${callId} must stay in its own step`)
      pending.delete(callId)
      resultText.set(callId, event.data.message.content[0].text)
    } else if (event.type === 'step/end') {
      assert.equal(pending.size, 0, `step ${event.data.step} leaves unresolved calls ${[...pending.keys()].join(',')}`)
    }
  }
  assert.equal(pending.size, 0)
  assert.equal(resultText.get('call_1'), 'Pruned output one')
  assert.equal(resultText.get('call_2'), 'Pruned output two')
})

test("compaction checkpoint preserves sourceCommandId across fork and edit to avoid corrupt log", async () => {
  const sourceHeader = { id: "source-cmd-cmp", version: 4, createdAt: 1, cwd: "/tmp" }
  const sourceEvents = [
    { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } },
    {
      type: "user/message", seq: 1, time: 11,
      data: { id: "u1", role: "user", content: [{ type: "text", text: "Old prompt" }], source: { kind: "user" } },
      surfaceOp: "append",
    },
    { type: "request/header", seq: 2, time: 12, data: { header: { config: { provider: "test-p", model: "test-m" } } } },
    {
      type: "assistant/message", seq: 3, time: 13,
      data: { turn: 1, step: 1, message: { id: "a1", role: "assistant", content: [{ type: "text", text: "Old reply" }], source: { kind: "model", provider: "test-p", model: "test-m" } } },
      surfaceOp: "append",
    },
    { type: "turn/end", seq: 4, time: 14, data: { turn: 1, reason: { kind: "completed" } } },
    {
      type: "compaction/start", seq: 5, time: 15,
      data: { compactionId: "cmp-cmd-1", sourceCommandId: "cmd-85707098-1", turn: 1 },
    },
    {
      type: "compaction/summary", seq: 6, time: 16,
      data: {
        compactionId: "cmp-cmd-1",
        sourceCommandId: "cmd-85707098-1",
        summary: [{ type: "text", text: "Original summary with command" }],
        shadowedRange: { start: 1, end: 3 },
        shadowedSeqs: [1, 3],
        shadowedTokenCount: 100,
        provider: "test-p",
        model: "test-m",
      },
    },
    {
      type: "user/message", seq: 7, time: 17,
      data: {
        id: "u-cmp",
        role: "user",
        content: [{ type: "text", text: "This is an automatically generated checkpoint...\n\n<compacted-summary>\nOriginal summary with command\n</compacted-summary>" }],
        source: { kind: "compact-checkpoint", compactionId: "cmp-cmd-1", sourceCommandId: "cmd-85707098-1" },
      },
      surfaceOp: { op: "replace", startSeq: 1, endSeq: 3 },
      sourceEventSeqs: [5, 6, 1, 3],
    },
    {
      type: "compaction/end", seq: 8, time: 18,
      data: { compactionId: "cmp-cmd-1", sourceCommandId: "cmd-85707098-1", turn: 1 },
    },
  ]

  let routeHandler
  let created
  const followups = []

  const sourceAgent = {
    session: {
      id: "source-cmd-cmp",
      header: sourceHeader,
      events: sourceEvents,
      snapshotEvents() { return this.events },
    },
    options: { provider: "test-p", model: "test-m" },
    runMaintenance: async fn => fn(sourceAgent),
  }
  const childSession = {
    id: "child-cmp-cmd",
    header: { id: "child-cmp-cmd", version: 4, createdAt: 20 },
    events: [],
    snapshotEvents() { return this.events },
  }

  const ctx = {
    effect: fn => fn(),
    webServer: { register: entry => { assert.equal(entry.auth, 'required'); routeHandler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: childSession,
            followup: message => followups.push(message),
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  }

  messageEdit.apply(ctx)

  const forkPayload = {
    action: "fork",
    sessionId: "source-cmd-cmp",
    rows: [
      { kind: "user", text: "Old prompt", sourceEventSeq: 1 },
      { kind: "assistant.response", text: "Old reply", sourceEventSeq: 3 },
      { kind: "compaction", text: "Original summary with command", compactionId: "cmp-cmd-1", sourceEventSeq: 7 },
      { kind: "user", text: "Next prompt" },
    ],
  }

  const postReq = {
    method: "POST",
    url: "/message-edit",
    headers: { host: "127.0.0.1" },
    on(event, listener) {
      if (event === "data") listener(Buffer.from(JSON.stringify(forkPayload)))
      if (event === "end") queueMicrotask(listener)
    },
  }

  let postStatus
  let postBody
  await routeHandler(postReq, {
    writeHead: val => { postStatus = val },
    end: val => { postBody = JSON.parse(val) },
  })

  assert.equal(postStatus, 200, JSON.stringify(postBody))
  assert.ok(created)

  const seed = created.seed
  const cmpStart = seed.find(e => e.type === "compaction/start")
  const cmpSummary = seed.find(e => e.type === "compaction/summary")
  const cmpUser = seed.find(e => e.type === "user/message" && e.data.source?.kind === "compact-checkpoint")
  const cmpEnd = seed.find(e => e.type === "compaction/end")

  assert.ok(cmpStart, "compaction/start must exist in seed")
  assert.ok(cmpSummary, "compaction/summary must exist in seed")
  assert.ok(cmpUser, "compaction user/message must exist in seed")
  assert.ok(cmpEnd, "compaction/end must exist in seed")

  assert.equal(cmpStart.data.sourceCommandId, "cmd-85707098-1", "compaction/start must have sourceCommandId")
  assert.equal(cmpSummary.data.sourceCommandId, "cmd-85707098-1", "compaction/summary must have sourceCommandId")
  assert.equal(cmpUser.data.source.sourceCommandId, "cmd-85707098-1", "checkpoint user/message must have sourceCommandId")
  assert.equal(cmpEnd.data.sourceCommandId, "cmd-85707098-1", "compaction/end must have sourceCommandId")
})

for (const [preset, mode, policy] of [
  ['read-only', 'read-only', 'ask'],
  ['full-access', 'danger-full-access', 'never'],
  ['custom', 'workspace-write', 'never'],
]) {
  for (const rows of [[], [{ kind: 'user', text: 'selected question' }], [
    { kind: 'user', text: 'selected question' },
    { kind: 'assistant.response', text: 'selected reply' },
  ]]) {
    test(`fork preserves current ${preset} permissions with ${rows.length} selected rows`, async () => {
      const permissions = [
        { type: 'permission/preset', data: { preset } },
        { type: 'sandbox/mode', data: { mode } },
        { type: 'approval/policy', data: { policy } },
      ]
      const events = [
        { type: 'permission/preset', data: { preset: 'workspace-write' } },
        { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
        { type: 'approval/policy', data: { policy: 'ask' } },
        ...permissions,
      ].map((event, seq) => ({ ...event, seq, time: seq }))
      const session = {
        id: 'permission-source',
        header: { id: 'permission-source', version: 4, createdAt: 1 },
        snapshotEvents: () => events,
      }
      const source = {
        session,
        options: { provider: 'test', model: 'test' },
        runMaintenance: async fn => fn(source),
      }
      let handler
      let created
      const queued = []
      messageEdit.apply({
        effect: fn => fn(),
        webServer: { register: entry => { handler = entry.handler } },
        agents: {
          get: () => source,
          create: async options => {
            created = options
            return { agent: { session, followup: message => queued.push(message) }, dispose: async () => {} }
          },
        },
        sessions: { flush: async () => {} },
        workspaceRegistry: { list: () => [] },
        get: () => undefined,
      })
      let status
      let body
      await handler({
        method: 'POST', url: '/message-edit', headers: { host: '127.0.0.1' },
        on(event, listener) {
          if (event === 'data') listener(Buffer.from(JSON.stringify({ action: 'fork', sessionId: session.id, rows })))
          if (event === 'end') queueMicrotask(listener)
        },
      }, {
        writeHead: value => { status = value },
        end: value => { body = JSON.parse(value) },
      })
      assert.equal(status, 200, JSON.stringify(body))
      for (const expected of permissions) {
        const matching = created.seed.filter(event => event.type === expected.type)
        assert.equal(matching.length, 1, 'Only the latest permission state should be carried')
        assert.deepEqual(matching[0].data, expected.data)
      }
      assert.equal(queued.length, rows.at(-1)?.kind === 'user' ? 1 : 0)
      assert.doesNotThrow(() => foldSurface(created.seed))
    })
  }
}
