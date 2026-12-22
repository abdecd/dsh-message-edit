/** Host half of Message Edit: turn-atomic forks and structurally reversible versions. */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { installModelSelection, type Agent, type AgentHandle, type AgentOptions, type AgentSetup, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import {
  SessionLogOffset,
  type SessionId,
  SessionSeq,
  buildForkSeed,
  type Session,
  type SessionEvent,
  type SessionEventType,
  type SurfaceEventType,
  type SurfaceIntent,
  type EpochHeader,
  type RequestContext,
  type RequestHeaderReason,
} from '@deepseek-ai/dsh-session'
import type {
  SessionLineageNode,
  SessionRecord,
} from '@deepseek-ai/dsh-session-query'
import {
  createSystemMessage,
  createToolResultMessage,
  type AssistantMessage,
  type AssistantStreamRecord,
  type ContentBlock,
  type MessageId,
  type ReasoningEffortId,
  type SystemMessage,
  type ToolCallId,
  type ToolResultMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  MESSAGE_EDIT_PATH,
  MESSAGE_EDIT_VERSION_SCHEMA,
  type AgentPresetOption,
  type CascadePolicy,
  type EditOperation,
  type EditableBlockKind,
  type EditableMessageBlock,
  type ForkMessageRow,
  type ForkOperation,
  type LegacyMessageEditVersionEvent,
  type MessageEditEffect,
  type MessageEditOperation,
  type MessageEditOperationResult,
  type MessageEditTimeline,
  type MessageEditVersionEvent,
  type ModelRoute,
  type RetryableTurn,
  type StoredMessageEditVersionEvent,
  type VersionSummary,
} from './shared.ts'

export {
  MESSAGE_EDIT_PATH,
  MESSAGE_EDIT_VERSION_SCHEMA,
  MESSAGE_EDIT_VIEW_ORDER,
  retryTurnForEvent,
} from './shared.ts'
export type {
  AgentPresetOption,
  CascadePolicy,
  EditOperation,
  EditableBlockKind,
  EditableMessageBlock,
  ForkMessageRow,
  ForkOperation,
  MessageEditOperation,
  MessageEditOperationResult,
  MessageEditTimeline,
  MessageEditEffect,
  MessageEditInverse,
  MessageEditVersionEvent,
  ModelRoute,
  RerollOperation,
  RetryableTurn,
  RetryOperation,
  VersionOperation,
  VersionSummary,
} from './shared.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Durable branch provenance owned by moeblack/message-edit. */
    'message-edit/version': StoredMessageEditVersionEvent
    /** DSH's committed current directory; emitted at the end of a rebuilt Fork. */
    'working-directory/change': { cwd: string }
    'compaction/start': {
      compactionId: string
      sourceCommandId?: string
      turn: number | null
    }
    'compaction/summary': {
      compactionId: string
      sourceCommandId?: string
      summary: ContentBlock[]
      shadowedRange: { start: SessionSeq; end: SessionSeq }
      shadowedSeqs: SessionSeq[]
      shadowedTokenCount: number
      provider: string
      model: string
      maxTokens?: number
      usage?: unknown
      rawOutput?: ContentBlock[]
      llmStreamCall?: true
    }
    'compaction/end': {
      compactionId: string
      sourceCommandId?: string
      turn: number | null
      error?: string
    }
    'compaction/prune': {
      shadowedRange: { start: SessionSeq; end: SessionSeq }
      shadowedSeqs: SessionSeq[]
      shadowedTokenCount: number
    }
  }
}

/** Stable Cordis plugin name. */
export const name = 'message-edit'

/** Public services used by the branch transaction and timeline projection. */
export const inject = [
  'sessions',
  'agents',
  'agentPresets',
  'sessionPersistence',
  'sessionQuery',
  'workspaceRegistry',
  'webServer',
  'connection',
]

type UserEvent = SessionEvent<'user/message'>
type AssistantEvent = SessionEvent<'assistant/message'>
type ToolResultEvent = SessionEvent<'tool/result'>
interface ClosedTurn {
  turn: number
  startSeq: number
  endSeq: number
  user?: UserEvent
  assistants: AssistantEvent[]
  events: SessionEvent[]
}

interface ManualTurnItem {
  kind: 'header' | 'user' | 'assistant' | 'tool.result' | 'system' | 'compaction'
  header?: EpochHeader
  headerReason?: RequestHeaderReason
  context?: RequestContext
  system?: SystemMessage
  user?: UserMessage
  assistant?: AssistantMessage
  assistantStream?: AssistantStreamRecord[]
  assistantUsage?: AssistantEvent['data']['usage']
  assistantInterrupted?: true
  toolResult?: ToolResultMessage
  toolResultError?: ToolResultEvent['data']['error']
  toolResultMeta?: ToolResultEvent['data']['meta']
  /** Used only when a selected/malformed result has no call row in the draft. */
  toolResultFallbackAssistant?: AssistantMessage
  compaction?: {
    compactionId: string
    sourceCommandId?: string
    summaryText: string
    userMessage: UserMessage
    shadowedTokenCount?: number
  }
}

interface ManualTurn {
  turn: number
  items: ManualTurnItem[]
}

interface OperationPlan {
  boundary: number
  version: MessageEditVersionEvent
  manualTurns: ManualTurn[]
  queuedUsers: UserMessage[]
}

interface VersionProjection {
  effect: MessageEditEffect
  inverseSessionId: string
  time: number
}

type MessageEditEffectDraft = Omit<MessageEditEffect, 'id'>

function pairVersionEffect(
  sourceSessionId: string,
  effect: MessageEditEffectDraft,
): MessageEditVersionEvent {
  return {
    schemaVersion: MESSAGE_EDIT_VERSION_SCHEMA,
    effect: { ...effect, id: crypto.randomUUID() },
    inverse: { kind: 'restore-version', sessionId: sourceSessionId },
  }
}

function isTextualBlock(block: ContentBlock | undefined): block is Extract<ContentBlock, { type: 'text' | 'reasoning' }> {
  return block?.type === 'text' || block?.type === 'reasoning'
}

function userText(message: UserMessage): string {
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function cloneUser(message: UserMessage, content: readonly ContentBlock[] = structuredClone(message.content)): UserMessage {
  return Object.freeze({
    id: crypto.randomUUID() as MessageId,
    role: 'user' as const,
    content: Object.freeze([...content]),
    source: Object.freeze({ kind: 'user' as const }),
  }) as UserMessage
}

/** Build a fresh user message from composed text. */
function newUserMessage(text: string): UserMessage {
  return Object.freeze({
    id: crypto.randomUUID() as MessageId,
    role: 'user' as const,
    content: Object.freeze([{ type: 'text', text }] as ContentBlock[]),
    source: Object.freeze({ kind: 'user' as const }),
  }) as UserMessage
}

function newInjectedUserMessage(text: string): UserMessage {
  return Object.freeze({
    id: crypto.randomUUID() as MessageId,
    role: 'user' as const,
    content: Object.freeze([{ type: 'text', text }] as ContentBlock[]),
    source: Object.freeze({ kind: 'user' as const }),
  }) as UserMessage
}

function isCompactionCheckpoint(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source = (event.data as any)?.source
  return source?.kind === 'compact-checkpoint' || (source?.kind === 'plugin' && source?.plugin === 'compact')
}

function extractCompactionSummary(content: readonly ContentBlock[]): string {
  const fullText = content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
  const matchCompact = fullText.match(/<compacted-summary>([\s\S]*?)<\/compacted-summary>/)
  if (matchCompact?.[1]) {
    return matchCompact[1].trim()
  }
  const match = fullText.match(/<summary>([\s\S]*?)<\/summary>/)
  if (match?.[1]) {
    return match[1].trim()
  }
  return fullText
}

function createCompactionUserMessage(
  summaryText: string,
  compactionId = crypto.randomUUID(),
  sourceCommandId?: string,
): UserMessage {
  const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'
  const SUMMARY_OPEN_TAG = '<compacted-summary>'
  const SUMMARY_CLOSE_TAG = '</compacted-summary>'
  return Object.freeze({
    id: crypto.randomUUID() as MessageId,
    role: 'user' as const,
    content: Object.freeze([
      {
        type: 'text',
        text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}\n${summaryText}\n${SUMMARY_CLOSE_TAG}`,
      },
    ] as ContentBlock[]),
    source: Object.freeze({
      kind: 'compact-checkpoint' as const,
      plugin: 'compact',
      compactionId,
      ...sourceCommandId !== undefined ? { sourceCommandId } : {},
    }),
  }) as unknown as UserMessage
}

function newToolResultMessage(text: string, callId = crypto.randomUUID() as ToolCallId): ToolResultMessage {
  return createToolResultMessage({
    callId,
    content: [{ type: 'text', text }],
    isError: false,
  })
}

function replaceTextBlock(content: readonly ContentBlock[], blockIndex: number, text: string): ContentBlock[] {
  const block = content[blockIndex]
  if (!isTextualBlock(block) && block?.type !== 'tool-call') throw new Error('所选内容块不是可编辑文本。')
  return content.map((candidate, index) => index === blockIndex
    ? ({ type: 'text', text } as ContentBlock)
    : structuredClone(candidate))
}

/** Surface range replaced by one event, when the event shadows earlier surface nodes. */
function surfaceReplacement(event: SessionEvent): { startSeq: number; endSeq: number } | undefined {
  const op = (event as { surfaceOp?: unknown }).surfaceOp
  if (typeof op !== 'object' || op === null || (op as { op?: unknown }).op !== 'replace') return undefined
  const { startSeq, endSeq } = op as { startSeq?: unknown; endSeq?: unknown }
  if (typeof startSeq !== 'number' || typeof endSeq !== 'number') return undefined
  return { startSeq, endSeq }
}

/** Logical order of a tool result; a replacement occupies the shadowed node's seat. */
function logicalSurfaceSeq(event: SessionEvent): number {
  return event.type === 'tool/result' ? surfaceReplacement(event)?.startSeq ?? event.seq : event.seq
}

/** Fold turn brackets; open tails are included so generated nodes appear immediately. */
function closedTurns(events: readonly SessionEvent[], includeOpen = true): ClosedTurn[] {
  const prunedToolResultSeqs = new Set<SessionSeq>()
  const replacementToolResults: ToolResultEvent[] = []
  for (const event of events) {
    if (event.type === 'compaction/prune') {
      const shadowed = (event.data as any)?.shadowedSeqs ?? []
      for (const seq of shadowed) prunedToolResultSeqs.add(seq as SessionSeq)
    }
  }

  const result: ClosedTurn[] = []
  let current: Omit<ClosedTurn, 'endSeq'> | undefined
  for (const event of events) {
    // A replacement tool result is appended at its physical commit point but
    // belongs to the earlier shadowed surface seat. Defer it until turns are
    // known so it lands in the right turn and chronological message order.
    if (event.type === 'tool/result' && surfaceReplacement(event) !== undefined) {
      replacementToolResults.push(event)
      continue
    }
    if (event.type === 'turn/start') {
      if (includeOpen && current !== undefined) {
        result.push({ ...current, endSeq: event.seq - 1 })
      }
      current = {
        turn: event.data.turn,
        startSeq: event.seq,
        assistants: [],
        events: [],
      }
      continue
    }
    if (current === undefined) {
      if (
        event.type === 'compaction/start' ||
        event.type === 'compaction/summary' ||
        event.type === 'compaction/end' ||
        isCompactionCheckpoint(event)
      ) {
        if (result.length > 0) {
          const last = result[result.length - 1]!
          last.events.push(event)
          last.endSeq = Math.max(last.endSeq === Number.POSITIVE_INFINITY ? 0 : last.endSeq, event.seq)
          continue
        }
      }
      if (
        event.type === 'system/message' ||
        event.type === 'user/message' ||
        event.type === 'assistant/message' ||
        event.type === 'tool/result' ||
        event.type === 'request/header' ||
        event.type === 'request/context' ||
        event.type === 'compaction/start' ||
        event.type === 'compaction/summary' ||
        event.type === 'compaction/end'
      ) {
        const lastTurn = result[result.length - 1]?.turn ?? 0
        const turnNum = typeof (event.data as { turn?: unknown })?.turn === 'number'
          ? (event.data as { turn: number }).turn
          : (lastTurn > 0 ? lastTurn + 1 : 1)
        current = {
          turn: turnNum,
          startSeq: event.seq,
          assistants: [],
          events: [],
        }
      } else {
        continue
      }
    }
    if (
      event.type === 'compaction/start' ||
      event.type === 'compaction/summary' ||
      event.type === 'compaction/end'
    ) {
      current.events.push(event)
      continue
    }
    if (event.type === 'user/message') {
      if (event.data.source.kind === 'user' && current.user === undefined) {
        current.user = event
      }
      current.events.push(event)
      continue
    }
    if (event.type === 'assistant/message' && (event.data.turn === undefined || event.data.turn === current.turn)) {
      current.assistants.push(event)
      current.events.push(event)
      continue
    }
    if (event.type === 'tool/result' && (event.data.turn === undefined || event.data.turn === current.turn)) {
      if (!prunedToolResultSeqs.has(event.seq as SessionSeq)) {
        current.events.push(event)
      }
      continue
    }
    if (event.type === 'system/message' && (event.data.turn === undefined || event.data.turn === current.turn)) {
      current.events.push(event)
      continue
    }
    if (event.type === 'request/header' || event.type === 'request/context') {
      current.events.push(event)
      continue
    }
    if (event.type === 'turn/end' && (event.data.turn === undefined || event.data.turn === current.turn)) {
      result.push({ ...current, endSeq: event.seq })
      current = undefined
    }
  }
  if (includeOpen && current !== undefined) {
    result.push({ ...current, endSeq: Number.POSITIVE_INFINITY })
  }
  for (const event of replacementToolResults) {
    const replacement = surfaceReplacement(event)!
    const owner = result.find(turn => replacement.startSeq >= turn.startSeq && replacement.startSeq <= turn.endSeq)
      ?? result.find(turn => turn.turn === event.data.turn)
      ?? result[result.length - 1]
    if (owner !== undefined) owner.events.push(event)
  }
  for (const turn of result) {
    turn.events.sort((a, b) => logicalSurfaceSeq(a) - logicalSurfaceSeq(b) || a.seq - b.seq)
  }
  return result
}

function formatToolResultText(event: ToolResultEvent): string {
  const msg = event.data.message
  const parts: string[] = []
  for (const block of msg.content) {
    if (block.type === 'text') {
      parts.push(block.text)
    } else if ((block as any).type === 'tool-result' && Array.isArray((block as any).content)) {
      for (const nested of (block as any).content) {
        if (nested.type === 'text') parts.push(nested.text)
      }
    }
  }
  return parts.join('\n') || ''
}

function editableMessages(turns: readonly ClosedTurn[]): EditableMessageBlock[] {
  const latestToolResultByCallId = new Map<string, number>()
  for (const turn of turns) {
    for (const event of turn.events) {
      if (event.type === 'tool/result') {
        const callId = event.data.message.source.callId
        if (callId) latestToolResultByCallId.set(callId, event.seq)
      }
    }
  }

  const result: EditableMessageBlock[] = []
  for (const turn of turns) {
    // Process events in logical surface order (replacements occupy their shadowed seat)
    for (const event of turn.events) {
      if (event.type === 'system/message') {
        const text = event.data.message.content.find(b => b.type === 'text')?.text ?? ''
        if (text) {
          result.push({
            key: `${String(event.seq)}:sys`,
            turn: turn.turn,
            eventSeq: event.seq,
            blockIndex: 0,
            kind: 'system',
            text,
            time: event.time,
          })
        }
      } else if (event.type === 'request/header') {
        const legacySystem = (event.data.header as { system?: string } | undefined)?.system
        if (legacySystem) {
          result.push({
            key: `${String(event.seq)}:sys`,
            turn: turn.turn,
            eventSeq: event.seq,
            blockIndex: 0,
            kind: 'system',
            text: legacySystem,
            time: event.time,
          })
        }
      } else if (event.type === 'user/message') {
        if (isCompactionCheckpoint(event)) {
          const compactionId = (event.data.source as any)?.compactionId
          const summaryEvent = turn.events.findLast(
            (e): e is SessionEvent<'compaction/summary'> =>
              e.type === 'compaction/summary' && (e.data as any)?.compactionId === compactionId,
          )
          const summaryText = (summaryEvent?.data.summary && Array.isArray(summaryEvent.data.summary))
            ? summaryEvent.data.summary
                .filter(b => b.type === 'text')
                .map(b => b.text)
                .join('\n')
            : extractCompactionSummary(event.data.content)
          result.push({
            key: `${String(event.seq)}:compact`,
            turn: turn.turn,
            eventSeq: event.seq,
            blockIndex: 0,
            kind: 'compaction',
            text: summaryText,
            time: event.time,
            ...compactionId ? { compactionId } : {},
            ...summaryEvent?.seq !== undefined ? { summaryEventSeq: summaryEvent.seq } : {},
            ...summaryEvent?.data.shadowedSeqs ? { shadowedItemCount: summaryEvent.data.shadowedSeqs.length } : {},
            ...summaryEvent?.data.shadowedTokenCount !== undefined ? { shadowedTokenCount: summaryEvent.data.shadowedTokenCount } : {},
          })
          continue
        }
        const isDirectUser = event.data.source.kind === 'user'
        for (const [blockIndex, block] of event.data.content.entries()) {
          if (block.type !== 'text') continue
          result.push({
            key: `${String(event.seq)}:${String(blockIndex)}`,
            turn: turn.turn,
            eventSeq: event.seq,
            blockIndex,
            kind: isDirectUser ? 'user' : 'context.inject',
            text: block.text,
            time: event.time,
          })
        }
      } else if (event.type === 'assistant/message') {
        for (const [blockIndex, block] of event.data.message.content.entries()) {
          if (isTextualBlock(block)) {
            result.push({
              key: `${String(event.seq)}:${String(blockIndex)}`,
              turn: turn.turn,
              eventSeq: event.seq,
              blockIndex,
              kind: block.type === 'reasoning' ? 'assistant.reasoning' : 'assistant.response',
              text: block.text,
              time: event.time,
            })
          } else if (block?.type === 'tool-call') {
            result.push({
              key: `${String(event.seq)}:${String(blockIndex)}`,
              turn: turn.turn,
              eventSeq: event.seq,
              blockIndex,
              kind: 'tool.call',
              text: block.arguments || '{}',
              time: event.time,
              toolName: block.name,
              callId: block.id,
            })
          }
        }
      } else if (event.type === 'tool/result') {
        const callId = event.data.message.source.callId
        if (callId && latestToolResultByCallId.get(callId) !== event.seq) {
          continue
        }
        result.push({
          key: `${String(event.seq)}:res`,
          turn: turn.turn,
          eventSeq: event.seq,
          blockIndex: 0,
          kind: 'tool.result',
          text: formatToolResultText(event),
          time: event.time,
          callId,
        })
      }
    }
  }
  return result
}

function retryableTurns(turns: readonly ClosedTurn[]): RetryableTurn[] {
  return turns.flatMap((turn): RetryableTurn[] => turn.user === undefined ? [] : [{
    turn: turn.turn,
    userEventSeq: turn.user.seq,
    preview: userText(turn.user.data),
    time: turn.user.time,
  }])
}

function downstreamUsers(turns: readonly ClosedTurn[], start: number): UserMessage[] {
  return turns.slice(start).flatMap((turn): UserMessage[] => turn.user === undefined
    ? []
    : [cloneUser(turn.user.data)])
}

/**
 * Agent inbox inserts are persisted immediately before a normal turn starts.
 * They are part of the source prefix, but a seeded child will consume them on
 * startup. Branch operations queue their replacement explicitly, so inheriting
 * that insert would run the original input once and the replacement again.
 */
function replayBoundary(events: readonly SessionEvent[], turn: ClosedTurn): number {
  const userId = turn.user?.data.id
  if (typeof userId !== 'string') return turn.startSeq - 1
  const pending = events.findLast(event => {
    if (event.type !== 'agent/inbox/spliced' || event.seq >= turn.startSeq) return false
    return event.data.target === 'next-turn' && event.data.inserted.some(message => message.id === userId)
  })
  return pending?.seq === undefined ? turn.startSeq - 1 : pending.seq - 1
}

function assistantReplacement(event: AssistantEvent, blockIndex: number, text: string): AssistantMessage {
  const replaced = replaceTextBlock(event.data.message.content, blockIndex, text)
    .filter(block => block.type === 'text' || block.type === 'reasoning' || block.type === 'tool-call')
  return Object.freeze({
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    content: Object.freeze(replaced),
    source: Object.freeze({
      kind: 'model' as const,
      provider: event.data.message.source.provider,
      model: event.data.message.source.model,
    }),
  }) as AssistantMessage
}

function editPlan(
  operation: EditOperation,
  turns: readonly ClosedTurn[],
  events: readonly SessionEvent[],
  fallback?: AgentOptions,
  preferred?: ModelRoute,
): OperationPlan {
  const turnIndex = turns.findIndex(turn => operation.eventSeq >= turn.startSeq && (turn.endSeq === Number.POSITIVE_INFINITY || operation.eventSeq <= turn.endSeq))
  const turn = turns[turnIndex]
  if (turn === undefined) throw new Error('所选消息不属于已落定回合。')
  const event = turn.user?.seq === operation.eventSeq
    ? turn.user
    : turn.assistants.find(candidate => candidate.seq === operation.eventSeq)
      ?? turn.events.find(candidate => candidate.seq === operation.eventSeq)
  if (event === undefined) throw new Error('所选消息不存在或不可编辑。')

  if (event.type === 'user/message') {
    if (isCompactionCheckpoint(event)) {
      const summaryText = extractCompactionSummary(event.data.content)
      const compactionId = (event.data.source as any)?.compactionId ?? crypto.randomUUID()
      const sourceCommandId = (event.data.source as any)?.sourceCommandId
      const newMsg = createCompactionUserMessage(operation.text, compactionId, sourceCommandId)
      const origSummaryEvent = events.findLast(
        (e): e is SessionEvent<'compaction/summary'> =>
          e.type === 'compaction/summary' && (e.data as any)?.compactionId === compactionId,
      )
      const startEvent = events.findLast(e => e.type === 'compaction/start' && e.seq < event.seq)
      const boundary = startEvent ? startEvent.seq - 1 : event.seq - 1
      const later = operation.cascade === 'preserve' ? downstreamUsers(turns, turnIndex + 1) : []
      return {
        boundary,
        version: pairVersionEffect(operation.sessionId, {
          operation: 'edit',
          cascade: operation.cascade,
          targetTurn: turn.turn,
          targetEventSeq: event.seq,
          targetBlockIndex: operation.blockIndex,
          blockKind: 'compaction',
          before: summaryText,
          after: operation.text,
        }),
        manualTurns: [{
          turn: turn.turn,
          items: [{
            kind: 'compaction',
            compaction: {
              compactionId,
              ...sourceCommandId !== undefined ? { sourceCommandId } : {},
              summaryText: operation.text,
              userMessage: newMsg,
              ...origSummaryEvent?.data.shadowedTokenCount !== undefined
                ? { shadowedTokenCount: origSummaryEvent.data.shadowedTokenCount }
                : {},
            },
          }],
        }],
        queuedUsers: later,
      }
    }
    const before = event.data.content[operation.blockIndex]
    if (before?.type !== 'text') throw new Error('所选用户消息块不是文本。')
    const edited = cloneUser(event.data, replaceTextBlock(event.data.content, operation.blockIndex, operation.text))
    const later = operation.cascade === 'preserve' ? downstreamUsers(turns, turnIndex + 1) : []
    return {
      boundary: replayBoundary(events, turn),
      version: pairVersionEffect(operation.sessionId, {
        operation: 'edit',
        cascade: operation.cascade,
        targetTurn: turn.turn,
        targetEventSeq: event.seq,
        targetBlockIndex: operation.blockIndex,
        blockKind: 'user',
        before: before.text,
        after: operation.text,
      }),
      manualTurns: [],
      queuedUsers: [edited, ...later],
    }
  }

  if (event.type === 'system/message' || event.type === 'request/header') {
    const beforeText = event.type === 'system/message'
      ? (event.data.message.content.find(b => b.type === 'text')?.text ?? '')
      : ((event.data.header as { system?: string } | undefined)?.system ?? '')
    const later = operation.cascade === 'preserve' ? downstreamUsers(turns, turnIndex + 1) : []
    const turnUser = turn.user ? [cloneUser(turn.user.data)] : []
    return {
      boundary: replayBoundary(events, turn),
      version: pairVersionEffect(operation.sessionId, {
        operation: 'edit',
        cascade: operation.cascade,
        targetTurn: turn.turn,
        targetEventSeq: event.seq,
        targetBlockIndex: operation.blockIndex,
        blockKind: 'system',
        before: beforeText,
        after: operation.text,
      }),
      manualTurns: [],
      queuedUsers: [...turnUser, ...later],
    }
  }

  if (event.type !== 'assistant/message') throw new Error('所选消息不存在或不可编辑。')

  const before = event.data.message.content[operation.blockIndex]
  if (!isTextualBlock(before) && before?.type !== 'tool-call') throw new Error('所选助手消息块不是文本或工具调用。')
  const blockKind: EditableBlockKind = before.type === 'reasoning'
    ? 'assistant.reasoning'
    : 'assistant.response'
  const beforeText = isTextualBlock(before)
    ? before.text
    : `[工具调用: ${before.name || 'tool'}]${before.arguments ? ` ${before.arguments}` : ''}`
  if (turn.user === undefined) throw new Error('所选助手消息没有可重建的用户输入。')

  const route = modelRoute(events, fallback, preferred)
  const manualTurnItems: ManualTurnItem[] = [
    { kind: 'user', user: cloneUser(turn.user.data) },
  ]
  if (turnIndex === 0) {
    const header = sourceLatestHeader(events, route)
    const context = sourceLatestContext(events, route)
    manualTurnItems.push({
      kind: 'header',
      header,
      ...context === undefined ? {} : { context },
    })
  }
  manualTurnItems.push({
    kind: 'assistant',
    assistant: assistantReplacement(event, operation.blockIndex, operation.text),
    // The original stream describes the unedited answer and cannot be replayed.
  })

  return {
    boundary: replayBoundary(events, turn),
    version: pairVersionEffect(operation.sessionId, {
      operation: 'edit',
      cascade: operation.cascade,
      targetTurn: turn.turn,
      targetEventSeq: event.seq,
      targetBlockIndex: operation.blockIndex,
      blockKind,
      before: beforeText,
      after: operation.text,
    }),
    manualTurns: [{
      turn: turn.turn,
      items: manualTurnItems,
    }],
    queuedUsers: operation.cascade === 'preserve'
      ? downstreamUsers(turns, turnIndex + 1)
      : [],
  }
}

function retryPlan(
  sessionId: string,
  turnNumber: number,
  cascade: CascadePolicy,
  turns: readonly ClosedTurn[],
  events: readonly SessionEvent[],
): OperationPlan {
  const turnIndex = turns.findIndex(turn => turn.turn === turnNumber)
  const turn = turns[turnIndex]
  if (turn?.user === undefined) throw new Error('所选回合没有可重放的用户输入。')
  return {
    boundary: replayBoundary(events, turn),
    version: pairVersionEffect(sessionId, {
      operation: 'retry',
      cascade,
      targetTurn: turn.turn,
      targetEventSeq: turn.user.seq,
    }),
    manualTurns: [],
    queuedUsers: cascade === 'preserve'
      ? downstreamUsers(turns, turnIndex)
      : [cloneUser(turn.user.data)],
  }
}

function rerollPlan(
  sessionId: string,
  turns: readonly ClosedTurn[],
  events: readonly SessionEvent[],
): OperationPlan {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn?.user === undefined) continue
    const target = turn.assistants.findLast(event => event.data.message.content.some(isTextualBlock))
    if (target === undefined) continue
    return {
      boundary: replayBoundary(events, turn),
      version: pairVersionEffect(sessionId, {
        operation: 'reroll',
        cascade: 'truncate',
        targetTurn: turn.turn,
        targetEventSeq: target.seq,
      }),
      manualTurns: [],
      queuedUsers: [cloneUser(turn.user.data)],
    }
  }
  throw new Error('当前会话没有可重生成的已落定助手回复。')
}

/**
 * Resolve optional client provenance against the source session named by the
 * operation. Provenance is an optimization for retaining complete messages;
 * an old tab, a version switch, or a stale selection can make it point at a
 * different log. In that case the caller must rebuild the row from its text.
 */
function sourceEvent(row: ForkMessageRow, events: readonly SessionEvent[]): SessionEvent | undefined {
  if (row.sourceEventSeq === undefined) return undefined
  const indexed = events[row.sourceEventSeq]
  if (indexed?.seq === row.sourceEventSeq) return indexed
  return events.find(event => event.seq === row.sourceEventSeq)
}

/**
 * Copy one source user message into a row-rebuilt branch seed.
 *
 * Goal-round attribution is admitted only against the durable `goal/change`
 * events that recorded each round. A rebuilt Fork has no inherited prefix and
 * carries visible rows only, so those lifecycle events are absent. Keep the
 * prompt as inert context instead of forging a goal round the new session
 * never admitted, which would fail strict goal-projection replay.
 */
function branchUserMessage(message: UserMessage): UserMessage {
  const source = message.source as { kind?: unknown }
  if (source.kind !== 'goal') return message
  return {
    ...message,
    source: { ...source, kind: 'goal-round' },
  } as unknown as UserMessage
}

function sourceUserMessage(
  row: ForkMessageRow,
  events: readonly SessionEvent[],
  expectedSource: 'user' | 'context',
): UserMessage | undefined {
  const event = sourceEvent(row, events)
  if (event?.type !== 'user/message') return undefined

  // Context producers can extend MessageSourceMap. Keep any non-user
  // user/message source intact instead of rejecting newer source kinds.
  const sourceKind = event.data.source.kind
  const matches = expectedSource === 'user'
    ? sourceKind === 'user'
    : sourceKind !== 'user'
  if (!matches) return undefined

  const index = row.sourceBlockIndex
  const block = index === undefined ? undefined : event.data.content[index]
  if (block?.type !== 'text') return undefined
  if (block.text === row.text) return branchUserMessage(event.data)
  return branchUserMessage({
    ...event.data,
    content: event.data.content.map((candidate, at) => at === index
      ? { ...candidate, text: row.text } as ContentBlock
      : candidate),
  } as UserMessage)
}

function routedConfig(
  base: EpochHeader['config'],
  route: ModelRoute,
): EpochHeader['config'] {
  // A composer route owns the effort as well as provider/model. Remove the
  // historical effort first so an omitted selected effort means provider
  // default, rather than silently inheriting the old model's effort.
  const { reasoningEffort: _historicalEffort, ...withoutHistoricalEffort } = base
  return {
    ...withoutHistoricalEffort,
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: route.reasoningEffort as ReasoningEffortId },
  }
}

function routedHeader(
  base: EpochHeader,
  route: ModelRoute,
): EpochHeader {
  const config = routedConfig(base.config, route)
  const routeChanged = base.config.provider !== config.provider
    || base.config.model !== config.model
    || base.config.reasoningEffort !== config.reasoningEffort
  // Adapter-default markers describe the old model/config and must not be
  // copied into a manually rebuilt header after the route changes.
  const header = routeChanged
    ? (({ adapterDefaults: _historicalDefaults, ...withoutHistoricalDefaults }) => withoutHistoricalDefaults)(base)
    : base
  return {
    ...header,
    config,
  }
}

function sourceLatestHeader(
  events: readonly SessionEvent[],
  route: ModelRoute,
): EpochHeader {
  const lastEvent = events.findLast((event): event is SessionEvent<'request/header'> => event.type === 'request/header')
  if (lastEvent !== undefined) return routedHeader(lastEvent.data.header, route)
  return routedHeader({ config: { provider: route.provider, model: route.model } }, route)
}

function sourceLatestContext(
  events: readonly SessionEvent[],
  route: ModelRoute,
): RequestContext | undefined {
  const lastEvent = events.findLast((event): event is SessionEvent<'request/context'> => event.type === 'request/context')
  if (lastEvent !== undefined) {
    return {
      ...lastEvent.data,
      provider: route.provider,
      model: route.model,
    }
  }
  return undefined
}

function sourceToolResult(
  row: ForkMessageRow,
  events: readonly SessionEvent[],
): Pick<ManualTurnItem, 'toolResult' | 'toolResultError' | 'toolResultMeta'> | undefined {
  const event = sourceEvent(row, events)
  if (event?.type !== 'tool/result') return undefined
  const original = event.data.message
  if (formatToolResultText(event) === row.text) {
    return {
      toolResult: original,
      ...(event.data.error === undefined ? {} : { toolResultError: event.data.error }),
      ...(event.data.meta === undefined ? {} : { toolResultMeta: event.data.meta }),
    }
  }

  let replaced = false
  const content = original.content.flatMap((block): ContentBlock[] => {
    if (block.type !== 'text') return [block]
    if (replaced) return []
    replaced = true
    return [{ ...block, text: row.text }]
  })
  if (!replaced) content.unshift({ type: 'text', text: row.text })
  return {
    toolResult: {
      ...original,
      content,
    } as ToolResultMessage,
    ...(event.data.error === undefined ? {} : { toolResultError: event.data.error }),
    ...(event.data.meta === undefined ? {} : { toolResultMeta: event.data.meta }),
  }
}

/** Recover the model-side call head when a result is selected without its call
 * row, or when reading a branch produced by the older mismatched-ID Fork code. */
function fallbackAssistantForToolResult(
  row: ForkMessageRow,
  events: readonly SessionEvent[],
  route: ModelRoute,
): AssistantMessage | undefined {
  const resultEvent = sourceEvent(row, events)
  const result = resultEvent?.type === 'tool/result' ? resultEvent : undefined
  const callId = (result?.data.message.toolCallId ?? result?.data.message.source.callId ?? row.callId) as ToolCallId | undefined
  if (callId === undefined) return undefined

  let exactBlock: Extract<ContentBlock, { type: 'tool-call' }> | undefined
  let nearbyBlock: Extract<ContentBlock, { type: 'tool-call' }> | undefined
  let modelSource: AssistantMessage['source'] | undefined
  let callEvent: Extract<SessionEvent, { type: 'tool/call' }> | undefined
  const limit = result?.seq ?? Number.POSITIVE_INFINITY

  for (const event of events) {
    if (event.seq >= limit) break
    if (event.type === 'tool/call' && event.data.callId === callId) callEvent = event
    if (event.type !== 'assistant/message') continue
    for (const block of event.data.message.content) {
      if (block.type !== 'tool-call') continue
      if (block.id === callId) {
        exactBlock = block
        modelSource = event.data.message.source
      } else if (
        result !== undefined
        && event.data.turn === result.data.turn
        && event.data.step === result.data.step
      ) {
        nearbyBlock = block
        modelSource = event.data.message.source
      }
    }
  }

  const template = exactBlock ?? nearbyBlock
  const call = template === undefined
    ? {
        type: 'tool-call' as const,
        id: callId,
        name: callEvent?.data.name ?? row.toolName ?? 'tool',
        arguments: callEvent?.data.arguments ?? '{}',
      }
    : { ...template, id: callId }

  return {
    id: crypto.randomUUID() as MessageId,
    role: 'assistant',
    content: [call],
    source: modelSource ?? { kind: 'model', provider: route.provider, model: route.model },
  } as AssistantMessage
}

/** Group draft rows into structured manual turns while cloning complete source
 * messages for unchanged/provenanced rows. New rows alone use text reconstruction. */
function groupForkRowsToTurns(
  rows: readonly ForkMessageRow[],
  route: ModelRoute,
  events: readonly SessionEvent[],
): ManualTurn[] {
  const turns: ManualTurn[] = []
  let current: ManualTurn | undefined
  let pendingAssistantRows: ForkMessageRow[] = []

  const flushAssistant = (turn: ManualTurn): void => {
    if (pendingAssistantRows.length === 0) return
    const sourceSeq = pendingAssistantRows[0]?.sourceEventSeq
    const source = sourceSeq === undefined ? undefined : sourceEvent(pendingAssistantRows[0]!, events)
    const sameSource = source !== undefined
      && pendingAssistantRows.every(row => row.sourceEventSeq === sourceSeq)

    if (sameSource && source?.type === 'assistant/message') {
      const editable = source.data.message.content
        .map((block, index) => ({ block, index }))
        .filter(({ block }) => block.type === 'text' || block.type === 'reasoning' || block.type === 'tool-call')
      const complete = editable.length === pendingAssistantRows.length
        && editable.every(({ index }, at) => pendingAssistantRows[at]?.sourceBlockIndex === index)
      if (complete) {
        const replacements = new Map(pendingAssistantRows.map(row => [row.sourceBlockIndex, row]))
        const content = source.data.message.content.map((block, index): ContentBlock => {
          const row = replacements.get(index)
          if (row === undefined) return block
          if (block.type === 'text' || block.type === 'reasoning') {
            return block.text === row.text ? block : { ...block, text: row.text }
          }
          if (block.type === 'tool-call') {
            return block.arguments === row.text ? block : { ...block, arguments: row.text }
          }
          return block
        })
        const unchanged = content.every((block, index) => block === source.data.message.content[index])
        turn.items.push({
          kind: 'assistant',
          assistant: unchanged ? source.data.message : { ...source.data.message, content } as AssistantMessage,
          ...(!unchanged || source.data.stream === undefined ? {} : { assistantStream: source.data.stream }),
          ...(source.data.usage === undefined ? {} : { assistantUsage: source.data.usage }),
          ...(source.data.interrupted === undefined ? {} : { assistantInterrupted: source.data.interrupted }),
        })
        pendingAssistantRows = []
        return
      }
    }

    const content: ContentBlock[] = pendingAssistantRows.flatMap((row): ContentBlock[] => {
      if (row.kind === 'assistant.reasoning') return row.text.length === 0 ? [] : [{ type: 'reasoning', text: row.text }]
      if (row.kind === 'assistant.response') return row.text.length === 0 ? [] : [{ type: 'text', text: row.text }]
      if (row.kind === 'tool.call') return [{
        type: 'tool-call',
        id: (row.callId || crypto.randomUUID()) as ToolCallId,
        name: row.toolName || 'tool',
        arguments: row.text || '{}',
      }]
      return []
    })
    if (content.length > 0) {
      turn.items.push({
        kind: 'assistant',
        assistant: {
          id: crypto.randomUUID() as MessageId,
          role: 'assistant',
          content,
          source: { kind: 'model', provider: route.provider, model: route.model },
        } as AssistantMessage,
      })
    }
    pendingAssistantRows = []
  }

  for (const row of rows) {
    if (row.kind === 'user') {
      if (current !== undefined) flushAssistant(current)
      current = { turn: turns.length + 1, items: [] }
      current.items.push({ kind: 'user', user: sourceUserMessage(row, events, 'user') ?? newUserMessage(row.text) })
      turns.push(current)
      continue
    }

    if (current === undefined) {
      current = { turn: turns.length + 1, items: [] }
      turns.push(current)
    }

    if (row.kind === 'assistant.reasoning' || row.kind === 'assistant.response' || row.kind === 'tool.call') {
      const pendingSource = pendingAssistantRows[0]?.sourceEventSeq
      if (pendingAssistantRows.length > 0 && pendingSource !== row.sourceEventSeq) flushAssistant(current)
      pendingAssistantRows.push(row)
    } else if (row.kind === 'system') {
      const origEvent = row.sourceEventSeq !== undefined ? sourceEvent(row, events) : undefined
      const origText = origEvent?.type === 'system/message'
        ? (origEvent.data.message.content.find(b => b.type === 'text')?.text ?? '')
        : ''
      const isEdited = row.text !== origText
      if (!isEdited) {
        // Unedited system prompts — the head and any later re-injection — are
        // runtime-managed: the target preset renders its own prompt into the
        // seed's head node. Baking the source text would pin the old preset,
        // and re-emitting a later injection would add a second system node.
        continue
      }
      flushAssistant(current)
      const header: EpochHeader = {
        config: routedConfig({ provider: route.provider, model: route.model }, route),
      }
      const context = sourceLatestContext(events, route)
      current.items.push({
        kind: 'header',
        header,
        ...context === undefined ? {} : { context },
      })
      current.items.push({
        kind: 'system',
        system: createSystemMessage(row.text),
      })
    } else if (row.kind === 'context.inject') {
      flushAssistant(current)
      current.items.push({
        kind: 'user',
        user: sourceUserMessage(row, events, 'context') ?? newInjectedUserMessage(row.text),
      })
    } else if (row.kind === 'tool.result') {
      flushAssistant(current)
      const cloned = sourceToolResult(row, events)
      const toolResult = cloned?.toolResult
        ?? newToolResultMessage(row.text, row.callId as ToolCallId | undefined)
      const fallbackAssistant = fallbackAssistantForToolResult(row, events, route) ?? {
        id: crypto.randomUUID() as MessageId,
        role: 'assistant' as const,
        content: [{
          type: 'tool-call' as const,
          id: toolResult.source.callId,
          name: row.toolName || 'tool',
          arguments: '{}',
        }],
        source: { kind: 'model' as const, provider: route.provider, model: route.model },
      } as AssistantMessage
      current.items.push({
        kind: 'tool.result',
        ...(cloned ?? {}),
        toolResult,
        toolResultFallbackAssistant: fallbackAssistant,
      })
    } else if (row.kind === 'compaction') {
      flushAssistant(current)
      const origEvent = sourceEvent(row, events)
      const compactionId = row.compactionId
        ?? (origEvent?.type === 'user/message' ? (origEvent.data.source as any)?.compactionId : undefined)
        ?? crypto.randomUUID()
      const origSummaryEvent = events.findLast(
        (e): e is SessionEvent<'compaction/summary'> =>
          e.type === 'compaction/summary' && (e.data as any)?.compactionId === compactionId,
      )
      const origSourceCommandId = origEvent?.type === 'user/message'
        ? (origEvent.data.source as any)?.sourceCommandId
        : (origSummaryEvent?.data as any)?.sourceCommandId
      const userMessage: UserMessage = (origEvent?.type === 'user/message' && isCompactionCheckpoint(origEvent) && row.text === extractCompactionSummary(origEvent.data.content))
        ? origEvent.data
        : createCompactionUserMessage(row.text, compactionId, origSourceCommandId)
      const sourceCommandId = (userMessage.source as any)?.sourceCommandId ?? origSourceCommandId
      current.items.push({
        kind: 'compaction',
        compaction: {
          compactionId,
          ...sourceCommandId !== undefined ? { sourceCommandId } : {},
          summaryText: row.text,
          userMessage,
          ...origSummaryEvent?.data.shadowedTokenCount !== undefined
            ? { shadowedTokenCount: origSummaryEvent.data.shadowedTokenCount }
            : {},
        },
      })
    }
  }

  if (current !== undefined) flushAssistant(current)
  // Turn numbers are handed out while grouping, so a turn that grouping filled
  // but the seed never emits — an omitted system prompt leaves its turn empty —
  // must not consume one. The artifact has to open turn 1, or every cold reader
  // refuses the whole log ("turn/start does not open the expected turn").
  const filteredTurns = turns
    .filter(turn => turn.items.length > 0)
    .map((turn, index) => ({ ...turn, turn: index + 1 }))
  const hasHeader = filteredTurns.some(turn => turn.items.some(item => item.kind === 'header'))
  if (!hasHeader && filteredTurns.length > 0) {
    const header: EpochHeader = {
      config: routedConfig({ provider: route.provider, model: route.model }, route),
    }
    const context = sourceLatestContext(events, route)
    const firstTurn = filteredTurns[0]!
    const headerItem: ManualTurnItem = {
      kind: 'header',
      header,
      ...context === undefined ? {} : { context },
    }
    const userIndex = firstTurn.items.findIndex(item => item.kind === 'user')
    if (userIndex !== -1) {
      firstTurn.items.splice(userIndex + 1, 0, headerItem)
    } else {
      firstTurn.items.unshift(headerItem)
    }
  }
  // The format keeps exactly one system prompt, at surface node 0, and rewrites
  // that node in place when the prompt changes. A seed without any system node
  // makes the runtime append a mid-conversation system prompt, which cold
  // readers refuse ("system/message requires a protected first surface head").
  // Emit an empty head node instead: it carries no preset text, the target
  // preset still injects its own prompt, and the runtime fills the node in
  // place on the first step.
  const firstTurn = filteredTurns[0]
  if (firstTurn !== undefined && !firstTurn.items.some(item => item.kind === 'system' && item.system !== undefined)) {
    const userIndex = firstTurn.items.findIndex(item => item.kind === 'user')
    firstTurn.items.splice(userIndex === -1 ? 0 : userIndex, 0, {
      kind: 'system',
      system: createSystemMessage(''),
    })
  }
  return filteredTurns
}

function forkPlan(
  operation: ForkOperation,
  events: readonly SessionEvent[],
  fallback?: AgentOptions,
  preferred?: ModelRoute,
): OperationPlan {
  const rows = operation.rows
  let queuedUsers: UserMessage[] = []
  let seedRows = rows
  const last = rows[rows.length - 1]
  if (last !== undefined && last.kind === 'user') {
    queuedUsers = [sourceUserMessage(last, events, 'user') ?? newUserMessage(last.text)]
    seedRows = rows.slice(0, -1)
  }

  const route = modelRoute(events, fallback, preferred)
  const manualTurns = groupForkRowsToTurns(seedRows, route, events)

  return {
    boundary: -1,
    version: pairVersionEffect(operation.sessionId, {
      operation: 'fork',
      cascade: 'truncate',
      targetTurn: 0,
      targetEventSeq: 0,
      rowCount: rows.length,
    }),
    manualTurns,
    queuedUsers,
  }
}

function planOperation(
  operation: MessageEditOperation,
  events: readonly SessionEvent[],
  fallback?: AgentOptions,
  preferred?: ModelRoute,
): OperationPlan {
  const turns = closedTurns(events)
  const route = preferred ?? ('route' in operation ? operation.route : undefined)
  switch (operation.action) {
    case 'edit':
      return editPlan(operation, turns, events, fallback, route)
    case 'reroll':
      return rerollPlan(operation.sessionId, turns, events)
    case 'retry':
      return retryPlan(operation.sessionId, operation.turn, operation.cascade, turns, events)
    case 'fork':
      return forkPlan(operation, events, fallback, route)
  }
}

function modelRoute(
  events: readonly SessionEvent[],
  fallback?: AgentOptions,
  preferred?: ModelRoute,
): ModelRoute {
  if (preferred?.provider && preferred?.model) {
    return {
      provider: preferred.provider,
      model: preferred.model,
      ...preferred.reasoningEffort === undefined ? {} : { reasoningEffort: preferred.reasoningEffort },
    }
  }
  const config = events.findLast(event => event.type === 'request/header')?.data.header.config
  const provider = preferred?.provider ?? config?.provider ?? fallback?.provider
  const model = preferred?.model ?? config?.model ?? fallback?.model
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
    throw new Error('无法从会话历史解析模型路由。')
  }
  return {
    provider,
    model,
    ...config?.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort },
  }
}

function agentOptions(
  events: readonly SessionEvent[],
  fallback?: AgentOptions,
  preferred?: ModelRoute,
): AgentOptions {
  /* A composer-forwarded route wins over the last logged request/header so a
     re-execution follows the model and effort the chat input currently targets. */
  const route = modelRoute(events, fallback, preferred)
  const maxTokens = events.findLast(event => event.type === 'request/header')?.data.header.config?.maxTokens
    ?? fallback?.maxTokens
  return {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: route.reasoningEffort as ReasoningEffortId },
    ...maxTokens === undefined ? {} : { maxTokens },
  }
}

/** rc.1 derives the agent's choice from the durable selection projection. */
function modelSelectionOf(route: ModelRoute): ModelSelection {
  return {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: route.reasoningEffort as ReasoningEffortId },
  }
}

async function withSourceAgent<T>(
  ctx: Context,
  sessionId: SessionId,
  operation: (agent: Agent) => Promise<T>,
): Promise<T> {
  let handle: AgentHandle | undefined
  let agent = ctx.agents.get(sessionId)
  if (agent === undefined) {
    const snapshot = await ctx.sessionQuery.readSession(sessionId)
    handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: agentOptions(snapshot.events),
    })
    agent = handle.agent
  }
  try {
    return await agent.runMaintenance(async () => operation(agent))
  } finally {
    await handle?.dispose()
  }
}

function inheritedSeed(source: Session, boundary: number): SessionEvent[] {
  if (boundary === -1) return []
  const events = source.snapshotEvents()
  const boundaryEvent = events[boundary]
  if (boundary < 0 || boundaryEvent === undefined || boundaryEvent.seq !== boundary) {
    throw new Error('分支边界不是连续会话事件。')
  }
  // Preserve the exact parent cut and close any open step/turn only in the child.
  return buildForkSeed(events, SessionSeq(boundary))
}

/** Build seed envelopes locally; Session construction performs canonical validation and freezing. */
function appendLogSeedEvent<T extends Exclude<SessionEventType, SurfaceEventType>>(
  events: SessionEvent[],
  type: T,
  data: SessionEvent<T>['data'],
  ignorable = false,
): void {
  events.push({
    type,
    seq: events.length,
    time: Date.now(),
    data,
    /* Plugin-owned types are outside the core KNOWN_SESSION_EVENT_TYPES catalog; the
       envelope marker lets harness builds that do not know the type skip the record
       instead of refusing the whole log (SessionEvent.ignorable contract). */
    ...(ignorable ? { ignorable: true } : {}),
  } as SessionEvent<T>)
}

function appendSurfaceSeedEvent<T extends SurfaceEventType>(
  events: SessionEvent[],
  type: T,
  data: SessionEvent<T>['data'],
  intent: SurfaceIntent,
): void {
  events.push({
    type,
    seq: events.length,
    time: Date.now(),
    data,
    surfaceOp: intent.surfaceOp,
    ...intent.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: intent.sourceEventSeqs },
  } as unknown as SessionEvent<T>)
}

/** The surface node holding the system prompt, when the seed already has one. */
function systemHeadSeq(events: SessionEvent[]): SessionSeq | undefined {
  for (const seq of foldSurface(events, currentSessionMessageProjections).nodes) {
    const event = events[seq] ?? events.find(candidate => candidate.seq === seq)
    if (event?.type === 'system/message') return seq as SessionSeq
  }
  return undefined
}

function appendManualTurn(
  events: SessionEvent[],
  manual: ManualTurn,
  emittedCallIds: Set<string>,
  emittedResultCallIds: Set<string> = new Set<string>(),
): void {
  const { turn, items } = manual
  appendLogSeedEvent(events, 'turn/start', { turn })

  let step = 1
  let stepOpen = false
  const pendingCalls = new Set<ToolCallId>()

  const closeStep = (): void => {
    if (!stepOpen) return
    if (pendingCalls.size > 0) {
      throw new Error(`工具调用尚未返回结果（${[...pendingCalls].join(', ')}），无法重建有效的对话历史。`)
    }
    appendLogSeedEvent(events, 'step/end', { turn, step })
    step += 1
    stepOpen = false
    pendingCalls.clear()
  }

  const openAssistantStep = (
    assistant: AssistantMessage,
    usage?: AssistantEvent['data']['usage'],
    interrupted?: true,
    stream?: AssistantStreamRecord[],
  ): void => {
    closeStep()
    appendLogSeedEvent(events, 'step/start', { turn, step })
    stepOpen = true
    appendSurfaceSeedEvent(events, 'assistant/message', {
      turn,
      step,
      message: assistant,
      stream: stream ?? [],
      ...(usage === undefined ? {} : { usage }),
      ...(interrupted === undefined ? {} : { interrupted }),
    }, {
      surfaceOp: 'append',
    })

    for (const block of assistant.content) {
      if (block.type !== 'tool-call') continue
      if (!emittedCallIds.has(block.id)) {
        appendLogSeedEvent(events, 'tool/call', {
          turn,
          step,
          callId: block.id,
          name: block.name,
          arguments: block.arguments,
        })
        emittedCallIds.add(block.id)
      }
      pendingCalls.add(block.id)
    }

    if (pendingCalls.size === 0) closeStep()
  }

  for (const item of items) {
    if (item.kind === 'header') {
      closeStep()
      if (item.header !== undefined) {
        appendLogSeedEvent(events, 'request/header', {
          header: item.header,
          reason: item.headerReason ?? (events.some(e => e.type === 'request/header') ? 'change' : 'initial'),
        })
      }
      if (item.context !== undefined) {
        appendLogSeedEvent(events, 'request/context', item.context)
      }
    } else if (item.kind === 'system' && item.system !== undefined) {
      closeStep()
      appendLogSeedEvent(events, 'step/start', { turn, step })
      stepOpen = true
      // One system prompt lives at surface node 0, so an edited prompt rewrites
      // that node rather than appending a second one behind the conversation.
      const headSeq = systemHeadSeq(events)
      appendSurfaceSeedEvent(events, 'system/message', {
        turn,
        step,
        message: item.system,
      }, headSeq === undefined ? { surfaceOp: 'append' } : {
        surfaceOp: { op: 'replace', startSeq: headSeq, endSeq: headSeq },
        sourceEventSeqs: [headSeq],
      })
      closeStep()
    } else if (item.kind === 'user' && item.user !== undefined) {
      closeStep()
      appendSurfaceSeedEvent(events, 'user/message', item.user, { surfaceOp: 'append' })
    } else if (item.kind === 'assistant' && item.assistant !== undefined) {
      openAssistantStep(item.assistant, item.assistantUsage, item.assistantInterrupted, item.assistantStream)
    } else if (item.kind === 'tool.result' && item.toolResult !== undefined) {
      let toolResult = item.toolResult
      let callId = toolResult.source.callId

      if (emittedResultCallIds.has(callId)) {
        // Result already emitted for this call; drop duplicate to protect surface balance
        continue
      }

      // Backward compatibility for an old/stale browser bundle, which sent
      // neither provenance nor callId: pair results to open calls by draft order.
      // Never remap a known advertised call id; doing so hides ordering bugs and
      // pairs one call's output with another call's transcript entry.
      if (!emittedCallIds.has(callId) && stepOpen && !pendingCalls.has(callId) && pendingCalls.size > 0) {
        const inferred = pendingCalls.values().next().value
        if (inferred !== undefined) {
          callId = inferred
          toolResult = {
            ...toolResult,
            toolCallId: callId,
            source: { ...toolResult.source, callId },
          } as ToolResultMessage
        }
      }

      if (!stepOpen || !pendingCalls.has(callId)) {
        if (!emittedCallIds.has(callId) && item.toolResultFallbackAssistant !== undefined) {
          openAssistantStep(item.toolResultFallbackAssistant, undefined, undefined, item.assistantStream)
        } else if (!emittedCallIds.has(callId)) {
          if (!stepOpen) {
            appendLogSeedEvent(events, 'step/start', { turn, step })
            stepOpen = true
          }
          pendingCalls.add(callId)
        }
      }
      if (!stepOpen || !pendingCalls.has(callId)) {
        continue
      }
      appendSurfaceSeedEvent(events, 'tool/result', {
        turn,
        step,
        message: toolResult,
        ...(item.toolResultError === undefined ? {} : { error: item.toolResultError }),
        ...(item.toolResultMeta === undefined ? {} : { meta: item.toolResultMeta }),
      }, {
        surfaceOp: 'append',
      })
      emittedResultCallIds.add(callId)
      pendingCalls.delete(callId)
      if (pendingCalls.size === 0) closeStep()
    } else if (item.kind === 'compaction' && item.compaction !== undefined) {
      closeStep()
      const { compactionId, summaryText, userMessage, shadowedTokenCount } = item.compaction
      const sourceCommandId = item.compaction.sourceCommandId
        ?? (userMessage.source as any)?.sourceCommandId

      if (userMessage.source && typeof userMessage.source === 'object') {
        const currentSrcCmd = (userMessage.source as any).sourceCommandId
        if (currentSrcCmd !== sourceCommandId) {
          const nextSource = { ...(userMessage.source as any) }
          if (sourceCommandId !== undefined) {
            nextSource.sourceCommandId = sourceCommandId
          } else {
            delete nextSource.sourceCommandId
          }
          (userMessage as any).source = Object.freeze(nextSource)
        }
      }

      const currentSurface = foldSurface(events, currentSessionMessageProjections)
      const headSeq = currentSurface.nodes[0]
      const headEvent = headSeq !== undefined ? (events[headSeq] ?? events.find(e => e.seq === headSeq)) : undefined
      const isSystemHead = headEvent?.type === 'system/message'
      const firstIdx = isSystemHead ? 1 : 0
      const nodesToShadow = currentSurface.nodes.slice(firstIdx)

      if (nodesToShadow.length > 0) {
        const startSeq = nodesToShadow[0]!
        const endSeq = nodesToShadow[nodesToShadow.length - 1]!
        const shadowedSeqs = nodesToShadow

        appendLogSeedEvent(events, 'compaction/start', {
          compactionId,
          ...sourceCommandId !== undefined ? { sourceCommandId } : {},
          turn,
        } as any)

        appendLogSeedEvent(events, 'compaction/summary', {
          compactionId,
          ...sourceCommandId !== undefined ? { sourceCommandId } : {},
          summary: [{ type: 'text', text: summaryText }],
          shadowedRange: { start: startSeq as SessionSeq, end: endSeq as SessionSeq },
          shadowedSeqs: shadowedSeqs as SessionSeq[],
          shadowedTokenCount: shadowedTokenCount ?? 0,
          provider: (userMessage.source as any)?.provider ?? 'default',
          model: (userMessage.source as any)?.model ?? 'default',
        } as any)

        appendSurfaceSeedEvent(events, 'user/message', userMessage, {
          surfaceOp: { op: 'replace', startSeq: startSeq as SessionSeq, endSeq: endSeq as SessionSeq },
          sourceEventSeqs: [events[events.length - 2]!.seq, events[events.length - 1]!.seq, ...shadowedSeqs],
        })

        appendLogSeedEvent(events, 'compaction/end', {
          compactionId,
          ...sourceCommandId !== undefined ? { sourceCommandId } : {},
          turn,
        } as any)
      } else {
        appendSurfaceSeedEvent(events, 'user/message', userMessage, {
          surfaceOp: 'append',
        })
      }
    }
  }

  closeStep()
  appendLogSeedEvent(events, 'turn/end', { turn, reason: { kind: 'completed' } })
}

function versionSeed(
  source: Session,
  plan: OperationPlan,
  workingDirectory?: string,
): SessionEvent[] {
  const events = inheritedSeed(source, plan.boundary)
  const emittedCallIds = new Set<string>()
  const emittedResultCallIds = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/call' && typeof (event.data as any)?.callId === 'string') {
      emittedCallIds.add((event.data as any).callId)
    }
    if (event.type === 'tool/result' && typeof (event.data as any)?.message?.source?.callId === 'string') {
      emittedResultCallIds.add((event.data as any).message.source.callId)
    }
  }
  // Permissions are current session state, not part of the selected message
  // range. A rebuilt fork has no inherited prefix, and an earlier retry/edit
  // boundary may predate a permission change. Pin each latest knob before agent
  // initialization so the new-session defaults cannot replace the source state.
  const sourceEvents = source.snapshotEvents() as readonly { type: string; data: unknown }[]
  for (const type of ['permission/preset', 'sandbox/mode', 'approval/policy'] as const) {
    const latest = sourceEvents.findLast(event => event.type === type)
    if (latest !== undefined) {
      // These core events are registered by optional harness plugins, whose
      // SessionEventMap augmentations are not dependencies of this package.
      events.push({ type, data: latest.data, seq: events.length, time: Date.now() } as unknown as SessionEvent)
    }
  }
  appendLogSeedEvent(events, 'message-edit/version', plan.version, true)
  for (const manual of plan.manualTurns) appendManualTurn(events, manual, emittedCallIds, emittedResultCallIds)
  if (workingDirectory !== undefined) {
    // This is the child-owned directory boundary. Put it after reconstructed rows so
    // tool paths copied from the draft cannot select a stale linked worktree.
    appendLogSeedEvent(events, 'working-directory/change', { cwd: workingDirectory })
  }
  return events
}

function presetIdFromEvents(
  events: readonly SessionEvent[],
  fallback?: unknown,
): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as { type: string; data?: { agentPreset?: unknown } } | undefined
    if (event?.type !== 'agent-preset/selected') continue
    const selected = event.data?.agentPreset
    if (typeof selected === 'string' && selected.length > 0) return selected
  }
  return typeof fallback === 'string' && fallback.length > 0 ? fallback : undefined
}

function sessionPreset(session: Session): string | undefined {
  return presetIdFromEvents(session.snapshotEvents(), (session.header as { agentPreset?: unknown }).agentPreset)
}

interface AgentPresetServiceLike {
  remoteExportList?: () => Promise<{ presets?: readonly Record<string, unknown>[] }>
  resolve?: (id: string) => Promise<{ id: string }>
  mount?: (ctx: Context, id: string) => Promise<unknown>
}

function agentPresetService(ctx: Context): AgentPresetServiceLike | undefined {
  try {
    return ctx.get('agentPresets') as AgentPresetServiceLike | undefined
  } catch {
    return undefined
  }
}

async function availableAgentPresets(ctx: Context): Promise<AgentPresetOption[]> {
  const service = agentPresetService(ctx)
  if (typeof service?.remoteExportList !== 'function') return []
  try {
    const roster = await service.remoteExportList()
    if (!Array.isArray(roster.presets)) return []
    return roster.presets.flatMap((preset): AgentPresetOption[] => {
      const id = preset['id']
      if (typeof id !== 'string' || id.length === 0) return []
      const name = preset['name']
      const description = preset['description']
      const broken = preset['broken']
      return [{
        id,
        isDefault: preset['isDefault'] === true,
        ...typeof name === 'string' && name.length > 0 ? { name } : {},
        ...typeof description === 'string' && description.length > 0 ? { description } : {},
        ...typeof broken === 'string' && broken.length > 0 ? { broken } : {},
      }]
    })
  } catch {
    // Preset discovery is optional for old/rosterless deployments. Forks can
    // still inherit the source preset, while an explicit unknown override fails
    // in createVersionAgent below.
    return []
  }
}

function resolveSourceTitle(
  ctx: Context,
  source: Session,
  proposedTitle?: string,
): string | undefined {
  if (typeof proposedTitle === 'string' && proposedTitle.length > 0) return proposedTitle
  const titleService = ctx.get('sessionTitle') as { resolve?: (session: Session) => string } | undefined
  if (titleService?.resolve !== undefined) {
    try {
      const resolved = titleService.resolve(source)
      if (typeof resolved === 'string' && resolved.length > 0) return resolved
    } catch {
      // ignore
    }
  }
  const events = source.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'session/title' && typeof event.data === 'object' && event.data !== null && 'title' in event.data) {
      const title = (event.data as { title: unknown }).title
      if (typeof title === 'string' && title.length > 0) return title
    }
  }
  return undefined
}

async function createVersionAgent(
  ctx: Context,
  source: Session,
  childId: SessionId,
  plan: OperationPlan,
  options: AgentOptions,
  route: ModelRoute,
  title?: string,
  cwd?: string,
  presetOverride?: string,
  workingDirectory?: string,
): Promise<AgentHandle> {
  const seed = versionSeed(source, plan, workingDirectory)
  // The branch may retain an old model/selection (or request/header) from its
  // source. Request listeners alone do not update the durable projection: the
  // API controller installs its own selection cache when the child is opened
  // and would hydrate it from that old history. Record the forwarded choice in
  // the child-owned suffix before creation so all selection owners agree,
  // including after reconnect/resume. Keep it after the inherited boundary.
  appendLogSeedEvent(seed, 'model/selection', modelSelectionOf(route))
  const inheritedEventCount = plan.boundary >= 0
    ? SessionLogOffset(plan.boundary + 1)
    : undefined
  if (title !== undefined && (plan.boundary === -1 || plan.version.effect.operation === 'fork')) {
    appendLogSeedEvent(seed, 'session/title', {
      title,
      messageSeqs: [],
      source: { kind: 'user' },
    })
  }
  const presets = agentPresetService(ctx)
  const presetId = presetOverride ?? sessionPreset(source)
  let agentPreset: string | undefined
  let setup: AgentSetup | undefined
  if (presetId !== undefined) {
    if (presets?.resolve === undefined || presets.mount === undefined) {
      throw new Error('当前 DSH 没有可用的 agent preset 服务。')
    }
    const resolved = (await presets.resolve(presetId)).id
    agentPreset = resolved
    setup = async (agentCtx) => {
      // Install before mounting the preset, matching the normal Agent setup
      // order and ensuring preset request listeners see the selected route.
      installModelSelection(agentCtx)
      await presets.mount?.(agentCtx, resolved)
    }
  } else {
    setup = (agentCtx) => { installModelSelection(agentCtx) }
  }
  const childCwd = cwd ?? source.header.cwd
  /* Session.append() cannot set the envelope-level ignorable marker on
     plugin-owned events, so construct the complete branch snapshot. A non-empty
     inherited prefix is still a seeded Session: pass the exact cut so the
     persistence reader can distinguish source history from child-owned events. */
  const child = await ctx.agents.create({
    sessionId: childId,
    seed,
    ...(inheritedEventCount === undefined ? {} : { inheritedEventCount }),
    meta: {
      ...childCwd === undefined ? {} : { cwd: childCwd },
      parentSession: source.id,
      isSeeded: inheritedEventCount !== undefined,
      ...agentPreset === undefined ? {} : { agentPreset },
    },
    agentOptions: options,
    ...setup === undefined ? {} : { setup },
  })
  try {
    if (title !== undefined) {
      const titleService = ctx.get('sessionTitle') as { rename?: (session: Session, title: string) => void } | undefined
      if (titleService?.rename !== undefined) {
        try {
          titleService.rename(child.agent.session, title)
        } catch {
          // ignore
        }
      }
    }
    await ctx.sessions.flush(child.agent.session)
    return child
  } catch (error: unknown) {
    await child.dispose()
    throw error
  }
}

function sourceWorkspace(ctx: Context, sessionId: SessionId): Workspace | undefined {
  return ctx.workspaceRegistry.list().find(workspace => workspace.sessionIds.includes(sessionId))
}

function sourceWorkingDirectory(
  ctx: Context,
  source: Session,
  events: readonly SessionEvent[],
): string | undefined {
  try {
    const service = ctx.get('workingDirectory') as { get?: (session: Session) => unknown } | undefined
    const current = service?.get?.(source)
    if (typeof current === 'string' && current.length > 0) return current
  } catch {
    // Older or headless compositions may not mount the working-directory service.
  }
  const lastChange = events.findLast((event): event is SessionEvent<'working-directory/change'> =>
    event.type === 'working-directory/change')
  return lastChange?.data.cwd ?? source.header.cwd
}

function operationWorkspace(
  ctx: Context,
  sourceId: SessionId,
  operation: MessageEditOperation,
): Workspace | undefined {
  if (operation.action === 'fork' && operation.workspaceId !== undefined) {
    const workspace = ctx.workspaceRegistry.get(operation.workspaceId as WorkspaceId)
    if (workspace === undefined) throw new Error('目标工作区不存在。')
    return workspace
  }
  return sourceWorkspace(ctx, sourceId)
}

type OperationInverse = () => void | Promise<void>

async function recoverOperation(inverses: OperationInverse[]): Promise<void> {
  const failures: unknown[] = []
  for (const inverse of inverses.reverse()) {
    try {
      await inverse()
    } catch (error: unknown) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, '版本操作恢复失败。')
}

async function runOperation(ctx: Context, operation: MessageEditOperation): Promise<MessageEditOperationResult> {
  const sourceId = sessionIdOf(operation.sessionId)
  return withSourceAgent(ctx, sourceId, async (source) => {
    const childId = sessionIdOf(`session-${crypto.randomUUID()}`)
    const inverses: OperationInverse[] = []
    try {
      const events = source.session.snapshotEvents()
      const title = resolveSourceTitle(ctx, source.session, operation.title)
      const sourceProject = sourceWorkspace(ctx, sourceId)
      const workspace = operationWorkspace(ctx, sourceId, operation)
      const movesWorkspace = operation.action === 'fork'
        && operation.workspaceId !== undefined
        && workspace?.id !== sourceProject?.id
      const targetCwd = movesWorkspace ? workspace?.path : undefined
      const hasCommittedDirectory = events.some(event => event.type === 'working-directory/change')
      const childWorkingDirectory = targetCwd
        ?? (hasCommittedDirectory ? sourceWorkingDirectory(ctx, source.session, events) : undefined)
      // rc.1 prefers recorded choices over AgentOptions. Never let an old
      // selection in the copied prefix override the source's current model.
      const route = operation.route ?? source.model?.current() ?? modelRoute(events, source.options)
      const plan = planOperation(operation, events, source.options, route)
      const options = agentOptions(events, source.options, route)
      const child = await createVersionAgent(
        ctx,
        source.session,
        childId,
        plan,
        options,
        route,
        title,
        targetCwd,
        operation.action === 'fork' ? operation.agentPreset : undefined,
        childWorkingDirectory,
      )
      inverses.push(() => child.dispose())

      if (workspace !== undefined) {
        await workspace.attachSession(childId)
        inverses.push(() => workspace.detachSession(childId))
        if (operation.action === 'fork' && operation.workspaceId !== undefined) {
          for (const candidate of ctx.workspaceRegistry.list()) {
            if (candidate.id === workspace.id || !candidate.sessionIds.includes(childId)) continue
            await candidate.detachSession(childId)
            inverses.push(() => candidate.attachSession(childId))
          }
        }
      }
      for (const message of plan.queuedUsers) child.agent.followup(message)

      inverses.length = 0
      return { sessionId: childId, queuedTurns: plan.queuedUsers.length }
    } catch (error: unknown) {
      try {
        await recoverOperation(inverses)
      } catch (recoveryError: unknown) {
        throw new AggregateError([error, recoveryError], '版本操作及其恢复均失败。')
      }
      throw error
    }
  })
}

function ownVersionEvent(
  header: SessionRecord['header'],
  events: readonly SessionEvent[],
  inheritedEventCount = 0,
): VersionProjection | undefined {
  const parent = header.parentSession
  const inherited = (header as any).inheritedEventCount ?? (header as any).seedLength ?? inheritedEventCount
  let ownEvents = events.filter((event): event is SessionEvent<'message-edit/version'> => (
    // v3 → v4 migration namespaces unknown ignorable event types.
    (event.type === 'message-edit/version' || String(event.type) === 'plugin:message-edit/version')
      && event.seq >= inherited
  ))
  if (ownEvents.length > 1 && parent !== undefined) {
    const matchingParent = ownEvents.filter(event => {
      const data: any = event.data
      return (data?.inverse?.kind === 'restore-version' && data?.inverse?.sessionId === parent)
        || data?.sourceSessionId === parent
    })
    if (matchingParent.length === 1) {
      ownEvents = matchingParent
    }
  }
  if (ownEvents.length === 0) return undefined
  if (ownEvents.length > 1) {
    throw new Error(`会话 ${header.id} 包含多个自身版本效果。`)
  }
  const event = ownEvents[0]
  if (event === undefined) return undefined
  if ('schemaVersion' in event.data) {
    const version = event.data
    if (version.schemaVersion !== MESSAGE_EDIT_VERSION_SCHEMA) {
      throw new Error(`会话 ${header.id} 使用不支持的版本效果结构。`)
    }
    if (version.inverse.kind !== 'restore-version'
      || parent === undefined
      || version.inverse.sessionId !== parent) {
      throw new Error(`会话 ${header.id} 的版本效果与逆不匹配。`)
    }
    return { effect: version.effect, inverseSessionId: version.inverse.sessionId, time: event.time }
  }

  const legacy: LegacyMessageEditVersionEvent = event.data
  if (parent === undefined || legacy.sourceSessionId !== parent) {
    throw new Error(`会话 ${header.id} 的旧版恢复目标与父版本不匹配。`)
  }
  return {
    effect: {
      id: `legacy:${header.id}:${String(event.seq)}`,
      operation: legacy.operation,
      cascade: legacy.cascade,
      targetTurn: legacy.targetTurn,
      targetEventSeq: legacy.targetEventSeq,
      ...legacy.targetBlockIndex === undefined ? {} : { targetBlockIndex: legacy.targetBlockIndex },
      ...legacy.blockKind === undefined ? {} : { blockKind: legacy.blockKind },
      ...legacy.before === undefined ? {} : { before: legacy.before },
      ...legacy.after === undefined ? {} : { after: legacy.after },
    },
    inverseSessionId: legacy.sourceSessionId,
    time: event.time,
  }
}

function flattenLineage(
  root: SessionRecord,
  descendants: readonly SessionLineageNode[],
): Array<{ record: SessionRecord; depth: number }> {
  const result: Array<{ record: SessionRecord; depth: number }> = [{ record: root, depth: 0 }]
  const visit = (nodes: readonly SessionLineageNode[], depth: number): void => {
    const ordered = [...nodes].sort((left, right) => (
      left.session.header.createdAt - right.session.header.createdAt
      || String(left.session.header.id).localeCompare(String(right.session.header.id))
    ))
    for (const node of ordered) {
      result.push({ record: node.session, depth })
      visit(node.descendants, depth + 1)
    }
  }
  visit(descendants, 1)
  return result
}

/** Minimal read face of the optional persistence service; borrowed events are
 * consumed synchronously inside one timeline projection. */
interface PersistenceReaderLike {
  /** Legacy pre-RC2 reader. */
  inspect?: (sessionId: SessionId, signal?: AbortSignal) => Promise<{
    readonly meta?: SessionRecord['header']
    readonly inheritedEventCount?: number
    readonly events: readonly SessionEvent[]
  }>
  /** RC2 durable handle API; read() returns the complete stored log. */
  open?: (sessionId: SessionId, access: 'read', options?: { signal?: AbortSignal }) => Promise<{
    readonly inheritedEventCount?: number
    read(offset?: number, length?: number, options?: { signal?: AbortSignal }): Promise<{
      readonly events: readonly SessionEvent[]
    }>
    close(): Promise<void>
  }>
}

/** Bounded parallel inspection of persisted branches; matches the corpus worker shape. */
const TIMELINE_READ_CONCURRENCY = 4

async function mapConcurrent<T, R>(
  items: readonly T[],
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const run = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index] as T)
    }
  }
  const workers = Math.min(TIMELINE_READ_CONCURRENCY, items.length)
  await Promise.all(Array.from({ length: workers }, () => run()))
  return results
}

interface SessionLogData {
  readonly events: readonly SessionEvent[]
  readonly inheritedEventCount: number
}

function isUnsupportedPersistedLogError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('unknown to this harness') && message.includes('not marked ignorable')
}

/** Full log and exact inherited cut: live borrow, persisted inspection, query fallback. */
async function readSessionLog(ctx: Context, sessionId: SessionId): Promise<SessionLogData> {
  const live = ctx.sessions.get(sessionId)
  if (live !== undefined) {
    return {
      events: live.snapshotEvents(),
      inheritedEventCount: Number(live.inheritedEventCount ?? 0),
    }
  }
  const persistence = ctx.get('sessionPersistence') as PersistenceReaderLike | undefined
  if (typeof persistence?.open === 'function') {
    const handle = await persistence.open(sessionId, 'read')
    try {
      const read = await handle.read()
      return {
        events: read.events,
        inheritedEventCount: Number(handle.inheritedEventCount ?? 0),
      }
    } finally {
      await handle.close()
    }
  }
  if (typeof persistence?.inspect === 'function') {
    const inspected = await persistence.inspect(sessionId)
    return {
      events: inspected.events,
      inheritedEventCount: Number(inspected.inheritedEventCount ?? 0),
    }
  }
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  return {
    events: snapshot.events,
    inheritedEventCount: Number(snapshot.inheritedEventCount ?? 0),
  }
}

async function timeline(ctx: Context, sessionId: SessionId): Promise<MessageEditTimeline> {
  const targetTrace = await ctx.sessionQuery.traceSession(sessionId)
  const rootId = targetTrace.complete
    ? targetTrace.root.header.id
    : targetTrace.ancestors.at(-1)?.header.id ?? sessionId
  const rootTrace = rootId === sessionId ? targetTrace : await ctx.sessionQuery.traceSession(rootId)
  const lineage = flattenLineage(rootTrace.target, rootTrace.descendants)
  const loadedLogs = await mapConcurrent(lineage, async ({ record }): Promise<SessionLogData | undefined> => {
    try {
      if (record.header.id === sessionId) return await readSessionLog(ctx, sessionId)
      if (record.header.parentSession === undefined) return { events: [], inheritedEventCount: 0 }
      return await readSessionLog(ctx, record.header.id)
    } catch (error) {
      // Older plugin builds wrote message-edit/version without RC2's required
      // ignorable envelope marker. Do not let one stale descendant hide the
      // usable current branch; a failure on the requested session still fails
      // loudly so the UI can show the real problem.
      if (record.header.id !== sessionId && isUnsupportedPersistedLogError(error)) return undefined
      throw error
    }
  })
  const invalidIds = new Set<SessionId>()
  for (let index = 0; index < lineage.length; index += 1) {
    const record = lineage[index]!.record
    if (loadedLogs[index] === undefined || record.header.parentSession !== undefined && invalidIds.has(record.header.parentSession)) {
      invalidIds.add(record.header.id)
    }
  }
  const usable = lineage.flatMap(({ record, depth }, index) => invalidIds.has(record.header.id)
    ? []
    : [{ record, depth, log: loadedLogs[index]! }])
  const usableLineage = usable.map(({ record, depth }) => ({ record, depth }))
  const logs = usable.map(({ log }) => log)
  const recordsById = new Map(usableLineage.map(({ record }) => [record.header.id, record]))
  const currentPath = new Set<SessionId>()
  let pathId: SessionId | undefined = sessionId
  while (pathId !== undefined && !currentPath.has(pathId)) {
    currentPath.add(pathId)
    pathId = recordsById.get(pathId)?.header.parentSession
  }

  const versions: VersionSummary[] = usableLineage.map(({ record, depth }, index) => {
    const log = logs[index] ?? { events: [], inheritedEventCount: 0 }
    const version = ownVersionEvent(record.header, log.events, log.inheritedEventCount)
    return {
      sessionId: record.header.id,
      ...record.header.parentSession === undefined ? {} : { parentSessionId: record.header.parentSession },
      ...version === undefined ? {} : {
        effectId: version.effect.id,
        inverseSessionId: version.inverseSessionId,
      },
      createdAt: version?.time ?? record.header.createdAt,
      depth,
      current: record.header.id === sessionId,
      onCurrentEffectPath: currentPath.has(record.header.id),
      ...version === undefined ? {} : {
        operation: version.effect.operation,
        cascade: version.effect.cascade,
        targetTurn: version.effect.targetTurn,
        ...version.effect.blockKind === undefined ? {} : { blockKind: version.effect.blockKind },
        ...version.effect.before === undefined ? {} : { before: version.effect.before },
        ...version.effect.after === undefined ? {} : { after: version.effect.after },
        ...version.effect.rowCount === undefined ? {} : { rowCount: version.effect.rowCount },
      },
    }
  })
  const effectIds = new Set<string>()
  for (const version of versions) {
    if (version.effectId === undefined) continue
    if (effectIds.has(version.effectId)) throw new Error(`版本效果 ${version.effectId} 重复。`)
    effectIds.add(version.effectId)
  }

  const versionsById = new Map(versions.map(version => [version.sessionId, version]))
  const undoStack: string[] = []
  let undoCursor = versionsById.get(sessionId)
  while (undoCursor?.inverseSessionId !== undefined) {
    const inverseId = undoCursor.inverseSessionId
    if (undoStack.includes(inverseId)) throw new Error('版本效果逆链包含循环。')
    if (!versionsById.has(inverseId)) throw new Error(`恢复目标 ${inverseId} 不在可见版本树中。`)
    undoStack.push(inverseId)
    undoCursor = versionsById.get(inverseId)
  }
  const redoSessionIds = versions
    .filter(version => version.inverseSessionId === sessionId)
    .map(version => version.sessionId)

  const currentIndex = versions.findIndex(version => version.current)
  const currentLog = logs[currentIndex]?.events
  if (currentIndex < 0 || currentLog === undefined) throw new Error('当前版本不在版本树中。')
  const turns = closedTurns(currentLog)
  const currentRecord = usableLineage[currentIndex]?.record
  const currentPreset = presetIdFromEvents(
    currentLog,
    (currentRecord?.header as { agentPreset?: unknown } | undefined)?.agentPreset,
  )
  return {
    sessionId,
    messages: editableMessages(turns),
    retryableTurns: retryableTurns(turns),
    versions,
    agentPreset: currentPreset ?? null,
    presets: await availableAgentPresets(ctx),
    undoStack,
    redoSessionIds,
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('请求体必须是 JSON 对象。')
  }
  return value as Record<string, unknown>
}

function sessionIdOf(value: unknown): SessionId {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('sessionId 必须是非空字符串。')
  return value as SessionId
}

function optionalWorkspaceIdOf(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('workspaceId 必须是非空字符串。')
  return value
}

function optionalAgentPresetOf(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('agentPreset 必须是非空字符串。')
  return value
}

function integerOf(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${name} 必须是非负安全整数。`)
  }
  return value as number
}

function blockKindOf(value: unknown, label: string): EditableBlockKind {
  if (
    value === 'user' ||
    value === 'assistant.reasoning' ||
    value === 'assistant.response' ||
    value === 'system' ||
    value === 'tool.call' ||
    value === 'tool.result' ||
    value === 'context.inject' ||
    value === 'compaction'
  ) return value
  throw new TypeError(`${label} 消息块类型无效。`)
}

function cascadeOf(value: unknown): CascadePolicy {
  if (value !== 'truncate' && value !== 'preserve') throw new TypeError('cascade 必须是 truncate 或 preserve。')
  return value
}

/** Optional composer-forwarded model/effort selection; absence keeps the logged route. */
function modelRouteOf(value: unknown): ModelRoute | undefined {
  if (value === undefined) return undefined
  const record = objectValue(value)
  const provider = record['provider']
  const model = record['model']
  const reasoningEffort = record['reasoningEffort']
  if (typeof provider !== 'string' || provider.length === 0) throw new TypeError('route.provider 必须是非空字符串。')
  if (typeof model !== 'string' || model.length === 0) throw new TypeError('route.model 必须是非空字符串。')
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || reasoningEffort.length === 0)) {
    throw new TypeError('route.reasoningEffort 必须是非空字符串。')
  }
  return {
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }
}

function decodeOperation(value: unknown): MessageEditOperation {
  const record = objectValue(value)
  const sessionId = sessionIdOf(record['sessionId'])
  const route = modelRouteOf(record['route'])
  const title = typeof record['title'] === 'string' && record['title'].length > 0 ? record['title'] : undefined
  switch (record['action']) {
    case 'edit':
      if (typeof record['text'] !== 'string') throw new TypeError('text 必须是字符串。')
      return {
        action: 'edit',
        sessionId,
        eventSeq: integerOf(record['eventSeq'], 'eventSeq'),
        blockIndex: integerOf(record['blockIndex'], 'blockIndex'),
        text: record['text'],
        cascade: cascadeOf(record['cascade']),
        ...(route === undefined ? {} : { route }),
        ...(title === undefined ? {} : { title }),
      }
    case 'reroll':
      return { action: 'reroll', sessionId, ...(route === undefined ? {} : { route }), ...(title === undefined ? {} : { title }) }
    case 'retry':
      return {
        action: 'retry',
        sessionId,
        turn: integerOf(record['turn'], 'turn'),
        cascade: cascadeOf(record['cascade']),
        ...(route === undefined ? {} : { route }),
        ...(title === undefined ? {} : { title }),
      }
    case 'fork': {
      const workspaceId = optionalWorkspaceIdOf(record['workspaceId'])
      const agentPreset = optionalAgentPresetOf(record['agentPreset'])
      const rowsValue = record['rows']
      if (!Array.isArray(rowsValue)) throw new TypeError('rows 必须是数组。')
      const rows = rowsValue.map((row, index) => {
        const item = objectValue(row)
        const kind = blockKindOf(item['kind'], `rows[${index}].kind`)
        if (typeof item['text'] !== 'string') throw new TypeError(`rows[${index}].text 必须是字符串。`)
        const toolName = typeof item['toolName'] === 'string' ? item['toolName'] : undefined
        const callId = typeof item['callId'] === 'string' ? item['callId'] : undefined
        const compactionId = typeof item['compactionId'] === 'string' ? item['compactionId'] : undefined
        const sourceEventSeq = item['sourceEventSeq'] === undefined
          ? undefined
          : integerOf(item['sourceEventSeq'], `rows[${index}].sourceEventSeq`)
        const sourceBlockIndex = item['sourceBlockIndex'] === undefined
          ? undefined
          : integerOf(item['sourceBlockIndex'], `rows[${index}].sourceBlockIndex`)
        return {
          kind,
          text: item['text'],
          ...toolName ? { toolName } : {},
          ...callId ? { callId } : {},
          ...compactionId ? { compactionId } : {},
          ...sourceEventSeq === undefined ? {} : { sourceEventSeq },
          ...sourceBlockIndex === undefined ? {} : { sourceBlockIndex },
        }
      })
      return {
        action: 'fork',
        sessionId,
        rows,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
        ...(route === undefined ? {} : { route }),
        ...(title === undefined ? {} : { title }),
      }
    }
    default:
      throw new TypeError('action 必须是 edit、reroll、retry 或 fork。')
  }
}

function requestJson(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder()
    let text = ''
    request.on('data', (chunk) => {
      text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    })
    request.on('end', () => {
      try {
        text += decoder.decode()
        resolve(JSON.parse(text) as unknown)
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

function respondJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

async function handleRoute(ctx: Context, request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    if (request.method === 'GET') {
      const url = new URL(request.url ?? MESSAGE_EDIT_PATH, 'http://message-edit.local')
      const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
      respondJson(response, 200, await timeline(ctx, sessionId))
      return
    }
    if (request.method === 'POST') {
      respondJson(response, 200, await runOperation(ctx, decodeOperation(await requestJson(request))))
      return
    }
    response.writeHead(405)
    response.end()
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    respondJson(response, error instanceof TypeError ? 400 : 409, { error: message })
  }
}

/** Register the reversible route contribution. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: MESSAGE_EDIT_PATH,
    handler: (request, response) => handleRoute(ctx, request, response),
  }), 'message-edit: HTTP route')
}
