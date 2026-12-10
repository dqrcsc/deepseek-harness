/**
 * Pure semantic focus & high-level progress aggregator for the active Turn.
 *
 * Consumes existing client snapshots (`todos` projection, settled Turn nodes,
 * and live running tool calls) without touching `agent-loop` or introducing any
 * model-facing tool. Groups noisy low-level tool invocations into concise
 * human-readable knowledge-work phases.
 */
import type {
  ConversationNode,
  RunningToolCall,
  TodoItem,
} from '@deepseek-ai/dsh-client-ui-conversation/client'

/** High-level semantic stage classifying one tool invocation. */
export type TurnFocusStageKind =
  | 'reading'
  | 'analyzing'
  | 'authoring'
  | 'researching'
  | 'planning'
  | 'other'

/** One tool invocation attributed to the active Turn. */
export interface TurnFocusToolEntry {
  readonly callId: string
  readonly name: string
  readonly stage: TurnFocusStageKind
  readonly status: 'running' | 'done' | 'error'
  readonly target?: string
}

/** Consecutive same-stage tool calls collapsed into one high-level milestone. */
export interface TurnFocusStageGroup {
  readonly id: string
  readonly stage: TurnFocusStageKind
  readonly count: number
  readonly running: boolean
  readonly errorCount: number
  readonly latestTarget?: string
  readonly calls: readonly TurnFocusToolEntry[]
}

/** High-level progress summary rendered by {@link TurnFocusBar}. */
export interface TurnFocusSummary {
  readonly mode: 'todo' | 'phases'
  readonly todos: readonly TodoItem[]
  readonly completedTodos: number
  readonly totalTodos: number
  readonly activeTodo?: string
  readonly stages: readonly TurnFocusStageGroup[]
  readonly activeStage?: TurnFocusStageGroup
  readonly totalToolCalls: number
  readonly runningCallCount: number
}

const READ_TOOL_RE = /(?:^|_)(?:read|list|glob|grep|find|ls|cat|stat|inspect|view|inspect_)/i
const AUTHOR_TOOL_RE = /(?:^|_)(?:write|edit|patch|replace|create|present|save|append|delete|move|rename)/i
const ANALYZE_TOOL_RE = /(?:^|_)(?:bash|shell|pwsh|powershell|exec|run|terminal|ptc|python|script|sql|code)/i
const RESEARCH_TOOL_RE = /(?:^|_)(?:web|search|fetch|browser|browse|session_search|query|mcp|http|url)/i
const PLAN_TOOL_RE = /(?:^|_)(?:todo|plan|subagent|agent|ask_user|goal|schedule|team)/i

/**
 * Map a raw tool name onto a readable knowledge-work phase.
 * @param toolName - wire tool name.
 * @returns semantic phase category.
 */
export function classifyToolStage(toolName: string): TurnFocusStageKind {
  const normalized = toolName.trim().toLowerCase()
  if (PLAN_TOOL_RE.test(normalized)) return 'planning'
  if (AUTHOR_TOOL_RE.test(normalized)) return 'authoring'
  if (RESEARCH_TOOL_RE.test(normalized)) return 'researching'
  if (READ_TOOL_RE.test(normalized)) return 'reading'
  if (ANALYZE_TOOL_RE.test(normalized)) return 'analyzing'
  return 'other'
}

function shortBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = cleaned.split('/').at(-1)
  return base && base.length > 0 ? base : cleaned
}

function shortCommandTarget(command: string): string | undefined {
  const trimmed = command.trim()
  if (trimmed === '') return undefined
  const scriptMatch = trimmed.match(/[\w./-]+\.(?:py|sql|sh|ts|js|pptx|xlsx|csv|html|md)\b/i)
  if (scriptMatch !== null) return shortBasename(scriptMatch[0])
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? ''
  return firstLine.length > 42 ? `${firstLine.slice(0, 41)}…` : firstLine
}

interface PartialArgsReader {
  textPrefix: (key: string, maxLength: number) => string | undefined
}

function isPartialArgsReader(value: unknown): value is PartialArgsReader {
  return typeof value === 'object'
    && value !== null
    && 'textPrefix' in value
    && typeof (value as { textPrefix?: unknown }).textPrefix === 'function'
}

function parseRawArgs(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    // Incomplete or malformed streaming tool JSON yields no target label.
    void error
    return undefined
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined
}

function unwrapArgsObject(args: unknown): Record<string, unknown> | undefined {
  if (typeof args === 'string') return parseRawArgs(args)
  if (typeof args !== 'object' || args === null) return undefined
  if ('kind' in args && (args as { kind?: unknown }).kind === 'parsed' && 'value' in args) {
    const val = (args as { value?: unknown }).value
    return typeof val === 'object' && val !== null && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : undefined
  }
  if (!Array.isArray(args)) return args as Record<string, unknown>
  return undefined
}

function readStringArg(args: unknown, key: string): string | undefined {
  if (isPartialArgsReader(args)) return args.textPrefix(key, 120)
  const obj = unwrapArgsObject(args)
  if (obj === undefined) return undefined
  const val = obj[key]
  return typeof val === 'string' ? val : undefined
}

/**
 * Extract a concise human-readable target label (file basename, query, or script name) from tool arguments.
 * @param args - `PartialArguments` reader, raw JSON text, or plain argument object.
 * @returns concise target string, or undefined when none is discernible.
 */
export function extractToolTarget(args: unknown): string | undefined {
  if (args === null || args === undefined) return undefined
  for (const key of ['path', 'filePath', 'file_path', 'targetPath', 'file', 'cwd', 'directory']) {
    const val = readStringArg(args, key)
    if (val !== undefined && val.trim() !== '') return shortBasename(val.trim())
  }
  for (const key of ['query', 'pattern', 'url', 'title']) {
    const val = readStringArg(args, key)
    if (val !== undefined && val.trim() !== '') {
      const compact = val.trim()
      return compact.length > 42 ? `${compact.slice(0, 41)}…` : compact
    }
  }
  for (const key of ['command', 'cmd', 'script']) {
    const val = readStringArg(args, key)
    if (val !== undefined && val.trim() !== '') return shortCommandTarget(val)
  }
  return undefined
}

/**
 * Derive a high-level focus summary for the currently active Turn.
 * @param input - live running flag, projected todo items, materialized nodes, and live running tool calls.
 * @returns focus summary when there is active progress to surface, otherwise undefined.
 */
export function deriveTurnFocus(input: {
  readonly running: boolean
  readonly todos: readonly TodoItem[] | undefined
  readonly nodes: readonly ConversationNode[]
  readonly runningCalls: readonly RunningToolCall[]
}): TurnFocusSummary | undefined {
  const todos = input.todos ?? []
  const lastUserIndex = input.nodes.findLastIndex(node => node.kind === 'user')
  const turnNodes = lastUserIndex >= 0 ? input.nodes.slice(lastUserIndex + 1) : input.nodes

  const resultsByCallId = new Map<string, { readonly isError: boolean; readonly args: unknown }>()
  for (const node of turnNodes) {
    if (node.kind === 'tool-result') {
      resultsByCallId.set(node.callId, { isError: node.isError, args: node.args })
    }
  }
  const runningByCallId = new Map<string, RunningToolCall>()
  for (const live of input.runningCalls) {
    runningByCallId.set(live.callId, live)
  }

  const calls: TurnFocusToolEntry[] = []
  const seenCallIds = new Set<string>()

  for (const node of turnNodes) {
    if (node.kind === 'assistant') {
      for (const block of node.blocks) {
        if (block.kind !== 'tool-call' || seenCallIds.has(block.callId)) continue
        seenCallIds.add(block.callId)
        const result = resultsByCallId.get(block.callId)
        const live = runningByCallId.get(block.callId)
        const target = extractToolTarget(result?.args)
          ?? extractToolTarget(live?.args)
          ?? extractToolTarget(block.argsRaw)
        const status: TurnFocusToolEntry['status'] = result !== undefined
          ? (result.isError ? 'error' : 'done')
          : live !== undefined || input.running
            ? 'running'
            : 'done'
        calls.push({
          callId: block.callId,
          name: block.name,
          stage: classifyToolStage(block.name),
          status,
          ...(target === undefined ? {} : { target }),
        })
      }
    } else if (node.kind === 'tool-result') {
      if (seenCallIds.has(node.callId)) continue
      seenCallIds.add(node.callId)
      const name = node.name || node.call?.name || 'tool'
      const target = extractToolTarget(node.args) ?? extractToolTarget(node.call?.argsRaw)
      calls.push({
        callId: node.callId,
        name,
        stage: classifyToolStage(name),
        status: node.isError ? 'error' : 'done',
        ...(target === undefined ? {} : { target }),
      })
    }
  }

  for (const live of input.runningCalls) {
    if (seenCallIds.has(live.callId)) continue
    seenCallIds.add(live.callId)
    const target = extractToolTarget(live.args)
    calls.push({
      callId: live.callId,
      name: live.name,
      stage: classifyToolStage(live.name),
      status: 'running',
      ...(target === undefined ? {} : { target }),
    })
  }

  if (!input.running && todos.length === 0) return undefined
  if (!input.running && calls.length === 0 && todos.every(item => item.status === 'completed')) return undefined
  if (todos.length === 0 && calls.length === 0) return undefined

  const stages: TurnFocusStageGroup[] = []
  for (const call of calls) {
    const previous = stages.at(-1)
    if (previous !== undefined && previous.stage === call.stage) {
      const mergedCalls = [...previous.calls, call]
      stages[stages.length - 1] = {
        ...previous,
        count: mergedCalls.length,
        running: previous.running || call.status === 'running',
        errorCount: previous.errorCount + (call.status === 'error' ? 1 : 0),
        ...(call.target !== undefined
          ? { latestTarget: call.target }
          : previous.latestTarget !== undefined
            ? { latestTarget: previous.latestTarget }
            : {}),
        calls: mergedCalls,
      }
    } else {
      stages.push({
        id: `${call.stage}-${String(stages.length)}`,
        stage: call.stage,
        count: 1,
        running: call.status === 'running',
        errorCount: call.status === 'error' ? 1 : 0,
        ...(call.target === undefined ? {} : { latestTarget: call.target }),
        calls: [call],
      })
    }
  }

  const completedTodos = todos.filter(item => item.status === 'completed').length
  const inProgressTodo = todos.find(item => item.status === 'in_progress')
  const nextPendingTodo = todos.find(item => item.status === 'pending')
  const activeTodo = inProgressTodo?.content ?? nextPendingTodo?.content
  const activeStage = stages.findLast(stage => stage.running) ?? stages.at(-1)
  const runningCallCount = calls.filter(call => call.status === 'running').length

  return {
    mode: todos.length > 0 ? 'todo' : 'phases',
    todos,
    completedTodos,
    totalTodos: todos.length,
    ...(activeTodo === undefined ? {} : { activeTodo }),
    stages,
    ...(activeStage === undefined ? {} : { activeStage }),
    totalToolCalls: calls.length,
    runningCallCount,
  }
}
