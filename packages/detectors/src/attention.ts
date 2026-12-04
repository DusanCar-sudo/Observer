/**
 * Attention detector — "this agent needs a human" and "this agent lost the plot".
 *
 * TWO SIGNALS, BOTH GROUNDED IN THE LOOP DETECTOR'S BLIND SPOTS
 * -------------------------------------------------------------
 * loop.ts fires when the same call returns byte-identical results at pathological rate. Three
 * attention-worthy states escape it on purpose:
 *
 * 1. RETRY STORM (blocked). An agent retrying a *failing* call produces DIFFERENT results each
 *    time (different error text), so the two-sided (input+output) rule of loop.ts never fires —
 *    that rule was chosen to protect productive polling, and it is correct there. But an agent
 *    that has hit the same error N times inside one window is stuck, and a human wants to know.
 *    Signal: same normalised signature, `isError`, N occurrences in a sliding window. Threshold
 *    3, deliberately below loop's 5: an error twice might be a transient rate window (the
 *    2026-10-20 Groq 429 recovered after ~15 min); three in ten minutes is a pattern.
 *
 * 2. GOAL DRIFT / STALLED PROGRESS, measured against the agent's OWN todo list, not ours. The
 *    session log carries todo snapshots; they are the agent's declared plan. Two findings:
 *      a. REGRESSION — a snapshot where `completed` is lower than a previous snapshot. An agent
 *         that un-completes its own work has lost state; no polling pattern explains it.
 *      b. STALL — the same `completed` across 3+ snapshots while the agent made
 *         STALL_MIN_CALLS calls in between. Working hard with zero declared progress is the
 *         drift shape the README's "attention" job names. The call-count condition keeps honest
 *         waiting (an agent blocked on a teammate, few calls) out of the alarm.
 *
 * CONSERVATISM, SAME DOCTRINE AS loop.ts: a false accusation is the failure that gets Observer
 * switched off. Findings require observable evidence (error results seen, todos written); we
 * never infer intent. Pure functions over normalised events — no I/O, no mutation, no model
 * calls, observe-only by construction.
 *
 * @module @observer/detectors/attention
 */

import { createHash } from 'node:crypto'
import { callSignature, describeSignature } from './normalise.ts'
import type { DshSession, ToolEvent, TodoSnapshot } from '../../watcher/src/dsh-session.ts'

/** Same failing signature inside one window this many times = retry storm. See doc comment (1). */
export const DEFAULT_ERROR_THRESHOLD = 3

/**
 * Sliding window for retry storms, in ms. Matches loop.ts's window: same rate logic, same
 * calibration argument (a transient rate window recovers within ~15 min and rarely stacks 3
 * identical failures inside 10 minutes).
 */
export const DEFAULT_WINDOW_MS = 10 * 60 * 1000

/** Snapshots with unchanged `completed` before a stall is declared. */
export const DEFAULT_STALL_SNAPSHOTS = 3

/**
 * Tool calls that must have happened across the unchanged span for it to count as a stall.
 * Blocks "agent waited quietly for a teammate" false positives.
 */
export const DEFAULT_STALL_MIN_CALLS = 50

export interface RetryStormFinding {
  readonly sessionId: string
  readonly kind: 'retry-storm'
  readonly toolName: string
  /** Normalised signature; match key, not for display. */
  readonly signature: string
  readonly threshold: number
  readonly windowMs: number
  readonly firstSeq: number
  readonly firstTime: number
  readonly fireSeq: number
  readonly fireTime: number
  /** Total errors of this signature across the whole session. */
  readonly totalErrors: number
  /** Distinct result hashes across the errors — >1 proves loop.ts would NOT have caught this. */
  readonly distinctResults: number
  /** Truncated first error text, for the report. */
  readonly errorSample: string
}

export interface GoalDriftFinding {
  readonly sessionId: string
  readonly kind: 'goal-drift'
  /** 'regression' = completed went backwards; 'stall' = unchanged across snapshots + many calls. */
  readonly subtype: 'regression' | 'stall'
  readonly firstSeq: number
  readonly firstTime: number
  readonly fireSeq: number
  readonly fireTime: number
  /** completed count at the earlier snapshot (regression: the higher value). */
  readonly completedBefore: number
  readonly completedAfter: number
  readonly totalTodos: number
  /** Tool calls between the two snapshots (stall findings). */
  readonly callsBetween: number
}

export type AttentionFinding = RetryStormFinding | GoalDriftFinding

export interface AttentionScanResult {
  readonly findings: AttentionFinding[]
  readonly errorsSeen: number
  readonly todosSeen: number
}

interface ErrorGroup {
  signature: string
  name: string
  windowTimes: number[]
  firstSeq: number
  firstTime: number
  fireSeq: number
  fireTime: number
  totalErrors: number
  resultHashes: Set<string>
  errorSample: string
  fired: boolean
}

function truncate(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length <= n ? flat : `${flat.slice(0, n - 1)}…`
}

/** First 16 hex of sha256 — mirrors loop.ts's result hashing so counts are comparable. */
function resultHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/**
 * Detect retry storms: same normalised signature failing N times inside one sliding window.
 * Errors only — loop.ts owns the success-path pathology. Calls with no result are skipped:
 * an error we did not observe is an error we cannot count (loop.ts doctrine).
 */
export function detectRetryStorms(
  sessionId: string,
  events: readonly ToolEvent[],
  options: { errorThreshold?: number; windowMs?: number } = {},
): RetryStormFinding[] {
  const threshold = options.errorThreshold ?? DEFAULT_ERROR_THRESHOLD
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
  const groups = new Map<string, ErrorGroup>()
  const findings: RetryStormFinding[] = []

  for (const ev of events) {
    if (!ev.isError || !ev.hasResult) continue
    const signature = callSignature(ev.name, ev.argsRaw)
    let g = groups.get(signature)
    if (!g) {
      g = {
        signature,
        name: ev.name,
        windowTimes: [],
        firstSeq: ev.seq,
        firstTime: ev.time,
        fireSeq: 0,
        fireTime: 0,
        totalErrors: 0,
        resultHashes: new Set(),
        errorSample: truncate(ev.resultText, 120),
        fired: false,
      }
      groups.set(signature, g)
    }
    g.totalErrors += 1
    g.resultHashes.add(resultHash(ev.resultText))
    // Slide the window: drop occurrences older than windowMs behind this one.
    while (g.windowTimes.length > 0 && ev.time - g.windowTimes[0]! > windowMs) {
      g.windowTimes.shift()
    }
    g.windowTimes.push(ev.time)
    if (!g.fired && g.windowTimes.length >= threshold) {
      g.fired = true
      g.fireSeq = ev.seq
      g.fireTime = ev.time
      findings.push({
        sessionId,
        kind: 'retry-storm',
        toolName: g.name,
        signature: describeSignature(g.signature),
        threshold,
        windowMs,
        firstSeq: g.firstSeq,
        firstTime: g.firstTime,
        fireSeq: g.fireSeq,
        fireTime: g.fireTime,
        totalErrors: g.totalErrors,
        distinctResults: g.resultHashes.size,
        errorSample: g.errorSample,
      })
    }
  }
  return findings
}

/**
 * Detect goal drift from the agent's own todo snapshots.
 *
 * REGRESSION: a snapshot whose `completed` is lower than the immediately previous snapshot. One
 * drop is enough to alarm — the agent retracted its own declared progress. Comparing consecutive
 * snapshots (not the running maximum) keeps rewrite churn from stacking alarms; see the comment
 * in the loop body.
 *
 * STALL: a run of `stallSnapshots` snapshots with identical `completed` that spans at least
 * `stallMinCalls` tool calls from the first to the last snapshot in the run. Any change in
 * `completed` closes the run; the fire point is the snapshot that completes the run.
 */
export function detectGoalDrift(
  sessionId: string,
  todos: readonly TodoSnapshot[],
  events: readonly ToolEvent[],
  options: { stallSnapshots?: number; stallMinCalls?: number } = {},
): GoalDriftFinding[] {
  const stallSnapshots = options.stallSnapshots ?? DEFAULT_STALL_SNAPSHOTS
  const stallMinCalls = options.stallMinCalls ?? DEFAULT_STALL_MIN_CALLS
  const findings: GoalDriftFinding[] = []

  const callsBetween = (fromSeq: number, toSeq: number): number =>
    events.filter((e) => e.seq > fromSeq && e.seq <= toSeq).length

  const evalRun = (start: TodoSnapshot, last: TodoSnapshot, len: number): void => {
    if (len < stallSnapshots) return
    const calls = callsBetween(start.seq, last.seq)
    if (calls < stallMinCalls) return
    findings.push({
      sessionId,
      kind: 'goal-drift',
      subtype: 'stall',
      firstSeq: start.seq,
      firstTime: start.time,
      fireSeq: last.seq,
      fireTime: last.time,
      completedBefore: start.completed,
      completedAfter: last.completed,
      totalTodos: last.total,
      callsBetween: calls,
    })
  }

  let prevCompleted = -1
  let runStart: TodoSnapshot | null = null
  let runLast: TodoSnapshot | null = null
  let runLen = 0

  for (const t of todos) {
    // CONSECUTIVE drop only (not vs. the all-time max): a real corpus session rewrote its todo
    // list four times in seconds with lower counts each time — alarming every step below the
    // historical max turned one event into four alarms. Comparing to the immediately previous
    // snapshot keeps the alarm on the actual backwards step and stays quiet on rewrite churn.
    if (t.completed < prevCompleted) {
      findings.push({
        sessionId,
        kind: 'goal-drift',
        subtype: 'regression',
        firstSeq: t.seq,
        firstTime: t.time,
        fireSeq: t.seq,
        fireTime: t.time,
        completedBefore: prevCompleted,
        completedAfter: t.completed,
        totalTodos: t.total,
        callsBetween: 0,
      })
    }
    prevCompleted = t.completed

    if (runStart && runLast && t.completed === runStart.completed) {
      runLen += 1
      runLast = t
    } else {
      // A change in completed closes the previous run: evaluate it before resetting.
      if (runStart && runLast) evalRun(runStart, runLast, runLen)
      runStart = t
      runLast = t
      runLen = 1
    }
  }
  // Trailing run: same evaluation, no resetting snapshot after it.
  if (runStart && runLast) evalRun(runStart, runLast, runLen)
  return findings
}

/** Run both attention detectors over one decoded session. */
export function detectAttention(
  session: DshSession,
  options: {
    errorThreshold?: number
    windowMs?: number
    stallSnapshots?: number
    stallMinCalls?: number
  } = {},
): AttentionScanResult {
  const storms = detectRetryStorms(session.id, session.events, options)
  const drift = detectGoalDrift(session.id, session.todos, session.events, options)
  return {
    findings: [...storms, ...drift],
    errorsSeen: session.events.filter((e) => e.isError).length,
    todosSeen: session.todos.length,
  }
}

/** Human one-liner for a finding, in the style of loop.ts's describeFinding. */
export function describeAttentionFinding(f: AttentionFinding): string {
  const t = (ms: number) => new Date(ms).toISOString()
  if (f.kind === 'retry-storm') {
    return (
      `RETRY STORM ${f.toolName} — ${f.totalErrors} errors (first ${t(f.firstTime)}, ` +
      `fired at ${t(f.fireTime)} on #${f.threshold} in window), ` +
      `${f.distinctResults} distinct results: ${f.errorSample}`
    )
  }
  if (f.subtype === 'regression') {
    return (
      `GOAL DRIFT regression — todo completed ${f.completedBefore} → ${f.completedAfter} of ` +
      `${f.totalTodos} at ${t(f.fireTime)}; the agent un-declared its own progress`
    )
  }
  return (
    `GOAL DRIFT stall — completed stuck at ${f.completedAfter}/${f.totalTodos} across ` +
    `${f.callsBetween} calls (first ${t(f.firstTime)}, fired ${t(f.fireTime)})`
  )
}
