import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import * as messageEdit from '../index.mjs'

/** Run one Fork request against a synthetic source session. */
async function forkSeed(events, rows) {
  const sourceSession = {
    id: 'goal-source',
    header: { id: 'goal-source', version: SESSION_FORMAT_VERSION, createdAt: 1 },
    snapshotEvents: () => events,
  }
  const sourceAgent = {
    session: sourceSession,
    options: { provider: 'provider', model: 'model' },
    runMaintenance: async fn => fn(sourceAgent),
  }
  let handler
  let created
  messageEdit.apply({
    effect: fn => fn(),
    webServer: { register: entry => { handler = entry.handler } },
    agents: {
      get: () => sourceAgent,
      create: async options => {
        created = options
        return {
          agent: {
            session: {
              id: 'goal-child',
              header: { id: 'goal-child', version: SESSION_FORMAT_VERSION, createdAt: 2 },
              snapshotEvents: () => options.seed,
            },
            followup() {},
          },
          dispose: async () => {},
        }
      },
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { list: () => [] },
    get: () => undefined,
  })
  let status
  let body
  await handler({
    method: 'POST',
    url: '/message-edit',
    headers: { host: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(JSON.stringify({
        action: 'fork',
        sessionId: 'goal-source',
        rows,
      })))
      if (event === 'end') queueMicrotask(listener)
    },
  }, {
    writeHead: value => { status = value },
    end: value => { body = JSON.parse(value) },
  })
  assert.equal(status, 200, JSON.stringify(body))
  assert.ok(Array.isArray(created?.seed))
  return created
}

/** Decode the rebuilt seed through the strict current session-format catalog. */
function assertSeedDecodes(created) {
  const header = {
    id: 'goal-child',
    version: SESSION_FORMAT_VERSION,
    createdAt: 2,
    parentSession: 'goal-source',
    isSeeded: false,
    delegationDepth: 0,
  }
  const inheritedEventCount = created.inheritedEventCount ?? 0
  const restore = sessionFormatCatalog.createRestore(
    sessionFormatCatalog.encodeCurrentHeader(header, inheritedEventCount),
    { recovery: 'strict', validation: 'current' },
  )
  for (const event of created.seed) restore.decodeRow(sessionFormatCatalog.encodeCurrentEvent(event))
  restore.finish()
}

test('fork downgrades copied goal-round attribution to inert context', async () => {
  const goalText = '<goal_round>\nObjective: "test objective"\nRound: 1/2\n</goal_round>'
  const events = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    {
      type: 'goal/change', seq: 1, time: 2,
      data: {
        kind: 'goal/change',
        version: 1,
        operation: 'create',
        goal: {
          id: 'goal-1',
          revision: 1,
          objective: 'test objective',
          phase: 'active',
          maxGoalRounds: 2,
        },
        roundsStarted: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    },
    {
      type: 'user/message', seq: 2, time: 3,
      data: {
        id: 'goal-user',
        role: 'user',
        content: [{ type: 'text', text: goalText }],
        source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 },
      },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message', seq: 3, time: 4,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'assistant',
          role: 'assistant',
          content: [{ type: 'text', text: 'working' }],
          source: { kind: 'model', provider: 'provider', model: 'model' },
        },
      },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 4, time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  const created = await forkSeed(events, [
    { kind: 'context.inject', text: goalText, sourceEventSeq: 2, sourceBlockIndex: 0 },
    { kind: 'assistant.response', text: 'working', sourceEventSeq: 3, sourceBlockIndex: 0 },
  ])

  const users = created.seed.filter(event => event.type === 'user/message')
  assert.equal(users.length, 1)
  assert.equal(users[0].data.source.kind, 'goal-round')
  assert.equal(users[0].data.source.goalId, 'goal-1')
  assert.equal(users[0].data.source.revision, 1)
  assert.equal(users[0].data.source.round, 1)
  assert.equal(created.seed.some(event => event.type === 'goal/change'), false)
  assertSeedDecodes(created)
})

test('fork keeps unrelated non-user context sources intact', async () => {
  const skillText = '<skill>demo</skill>'
  const events = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    {
      type: 'user/message', seq: 1, time: 2,
      data: {
        id: 'skill-user',
        role: 'user',
        content: [{ type: 'text', text: skillText }],
        source: { kind: 'skill-invocation', name: 'demo', form: 'instructions' },
      },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message', seq: 2, time: 3,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'assistant',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'model', provider: 'provider', model: 'model' },
        },
      },
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  const created = await forkSeed(events, [
    { kind: 'context.inject', text: skillText, sourceEventSeq: 1, sourceBlockIndex: 0 },
    { kind: 'assistant.response', text: 'ok', sourceEventSeq: 2, sourceBlockIndex: 0 },
  ])

  const users = created.seed.filter(event => event.type === 'user/message')
  assert.equal(users.length, 1)
  assert.deepEqual(users[0].data.source, {
    kind: 'skill-invocation',
    name: 'demo',
    form: 'instructions',
  })
  assertSeedDecodes(created)
})
