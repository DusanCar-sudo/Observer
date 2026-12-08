/**
 * Cost & churn detectors — catches context-window bloat (byte-burn spikes) and high-velocity
 * single-tool churn that escape loop.ts because each call has slightly different arguments/results.
 *
 * Pure functions over normalised ToolEvent[] — no I/O, no mutation, no model calls.
 *
 * @module @observer/detectors/cost
 */

import type { DshSession, ToolEvent } from '../../watcher/src/dsh-session.ts'

/** Result bytes inside one sliding window that trigger a byte-burn spike (default 2 MB). */
export const DEFAULT_BURN_BYTES = 2 * 1024 * 1024

/** Sliding window in ms (10 minutes, matching loop.ts and attention.ts). */
export const DEFAULT_COST_WINDOW_MS = 10 * 60 * 1000

/** Calls to a single tool inside one sliding window that trigger tool-churn (default 30). */
export const DEFAULT_CHURN_CALLS = 30

export interface ByteBurnFinding {
  readonly sessionId: string
  readonly kind: 'byte-burn'
  readonly windowMs: number
  readonly thresholdBytes: number
  readonly firstSeq: number
  readonly firstTime: number
  readonly fireSeq: number
  readonly fireTime: number
  readonly windowBytes: number
  readonly callsInWindow: number
  readonly topTool: string
}

export interface ToolChurnFinding {
  readonly sessionId: string
  readonly kind: 'tool-churn'
  readonly toolName: string
  readonly windowMs: number
  readonly thresholdCalls: number
  readonly firstSeq: number
  readonly firstTime: number
  readonly fireSeq: number
  readonly fireTime: number
  readonly totalCalls: number
  readonly totalBytes: number
}

export type CostFinding = ByteBurnFinding | ToolChurnFinding

export interface CostScanResult {
  readonly findings: CostFinding[]
  readonly totalResultBytes: number
}

export function detectByteBurn(
  sessionId: string,
  events: readonly ToolEvent[],
  options: { burnBytes?: number; windowMs?: number } = {},
): ByteBurnFinding[] {
  const thresholdBytes = options.burnBytes ?? DEFAULT_BURN_BYTES
  const windowMs = options.windowMs ?? DEFAULT_COST_WINDOW_MS
  const window: ToolEvent[] = []
  let windowBytes = 0
  let fired = false
  const findings: ByteBurnFinding[] = []

  for (const ev of events) {
    if (!ev.hasResult || ev.resultBytes <= 0) continue
    while (window.length > 0 && ev.time - window[0]!.time > windowMs) {
      const dropped = window.shift()!
      windowBytes -= dropped.resultBytes
    }
    window.push(ev)
    windowBytes += ev.resultBytes

    if (!fired && windowBytes >= thresholdBytes) {
      fired = true
      const byTool = new Map<string, number>()
      for (const w of window) byTool.set(w.name, (byTool.get(w.name) ?? 0) + w.resultBytes)
      const topTool = [...byTool.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ev.name
      findings.push({
        sessionId,
        kind: 'byte-burn',
        windowMs,
        thresholdBytes,
        firstSeq: window[0]!.seq,
        firstTime: window[0]!.time,
        fireSeq: ev.seq,
        fireTime: ev.time,
        windowBytes,
        callsInWindow: window.length,
        topTool,
      })
    }
  }
  return findings
}

export function detectToolChurn(
  sessionId: string,
  events: readonly ToolEvent[],
  options: { churnCalls?: number; windowMs?: number } = {},
): ToolChurnFinding[] {
  const thresholdCalls = options.churnCalls ?? DEFAULT_CHURN_CALLS
  const windowMs = options.windowMs ?? DEFAULT_COST_WINDOW_MS
  const byTool = new Map<string, { window: ToolEvent[]; totalCalls: number; totalBytes: number; fired: boolean }>()
  const findings: ToolChurnFinding[] = []

  for (const ev of events) {
    let g = byTool.get(ev.name)
    if (!g) {
      g = { window: [], totalCalls: 0, totalBytes: 0, fired: false }
      byTool.set(ev.name, g)
    }
    g.totalCalls += 1
    g.totalBytes += ev.resultBytes
    while (g.window.length > 0 && ev.time - g.window[0]!.time > windowMs) {
      g.window.shift()
    }
    g.window.push(ev)
    if (!g.fired && g.window.length >= thresholdCalls) {
      g.fired = true
      findings.push({
        sessionId,
        kind: 'tool-churn',
        toolName: ev.name,
        windowMs,
        thresholdCalls,
        firstSeq: g.window[0]!.seq,
        firstTime: g.window[0]!.time,
        fireSeq: ev.seq,
        fireTime: ev.time,
        totalCalls: g.totalCalls,
        totalBytes: g.totalBytes,
      })
    }
  }
  return findings
}

export function detectCost(
  session: DshSession,
  options: { burnBytes?: number; churnCalls?: number; windowMs?: number } = {},
): CostScanResult {
  const burn = detectByteBurn(session.id, session.events, options)
  const churn = detectToolChurn(session.id, session.events, options)
  const totalResultBytes = session.events.reduce((n, e) => n + e.resultBytes, 0)
  return {
    findings: [...burn, ...churn],
    totalResultBytes,
  }
}

export function describeCostFinding(f: CostFinding): string {
  const t = (ms: number) => new Date(ms).toISOString()
  if (f.kind === 'byte-burn') {
    return (
      `BYTE BURN — ${(f.windowBytes / 1048576).toFixed(2)} MB across ${f.callsInWindow} calls ` +
      `(top tool: ${f.topTool}, fired ${t(f.fireTime)})`
    )
  }
  return (
    `TOOL CHURN ${f.toolName} — ${f.totalCalls} calls (>=${f.thresholdCalls} in window, ` +
    `${(f.totalBytes / 1024).toFixed(0)} kB, fired ${t(f.fireTime)})`
  )
}
