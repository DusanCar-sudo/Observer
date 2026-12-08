import test from 'node:test'
import assert from 'node:assert/strict'
import { detectByteBurn, detectToolChurn, detectCost } from '../src/cost.ts'
import type { DshSession, ToolEvent } from '../../watcher/src/dsh-session.ts'

function mkEvent(seq: number, time: number, name: string, resultBytes: number): ToolEvent {
  return {
    seq,
    turn: 1,
    step: seq,
    callId: `c-${seq}`,
    name,
    argsRaw: JSON.stringify({ n: seq }),
    resultText: 'x',
    resultBytes,
    isError: false,
    time,
    hasResult: true,
  }
}

test('detectByteBurn fires when window result bytes cross threshold', () => {
  const base = 1_700_000_000_000
  const events = [
    mkEvent(1, base, 'read_file', 900_000),
    mkEvent(2, base + 1000, 'read_file', 900_000),
    mkEvent(3, base + 2000, 'grep', 400_000),
  ]
  const findings = detectByteBurn('s1', events, { burnBytes: 2_000_000, windowMs: 60_000 })
  assert.equal(findings.length, 1)
  assert.equal(findings[0]!.topTool, 'read_file')
  assert.equal(findings[0]!.fireSeq, 3)
})

test('detectByteBurn stays quiet when bytes are spaced outside window', () => {
  const base = 1_700_000_000_000
  const events = [
    mkEvent(1, base, 'read_file', 1_500_000),
    mkEvent(2, base + 120_000, 'read_file', 1_500_000),
  ]
  const findings = detectByteBurn('s1', events, { burnBytes: 2_000_000, windowMs: 60_000 })
  assert.equal(findings.length, 0)
})

test('detectToolChurn fires on high-velocity single-tool bursts', () => {
  const base = 1_700_000_000_000
  const events = Array.from({ length: 12 }, (_, i) => mkEvent(i + 1, base + i * 1000, 'Bash', 200))
  const findings = detectToolChurn('s1', events, { churnCalls: 10, windowMs: 60_000 })
  assert.equal(findings.length, 1)
  assert.equal(findings[0]!.toolName, 'Bash')
  assert.equal(findings[0]!.fireSeq, 10)
})

test('detectCost combines byte-burn and tool-churn', () => {
  const base = 1_700_000_000_000
  const session: DshSession = {
    id: 's-combo',
    version: 4,
    path: '/tmp/s.jsonl',
    events: Array.from({ length: 10 }, (_, i) => mkEvent(i + 1, base + i * 1000, 'Read', 250_000)),
    todos: [],
    unknownTypes: new Map(),
  }
  const res = detectCost(session, { burnBytes: 2_000_000, churnCalls: 10, windowMs: 60_000 })
  assert.equal(res.findings.length, 2)
  assert.equal(res.totalResultBytes, 2_500_000)
})
