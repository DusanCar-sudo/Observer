/**
 * Attention detector tests — `node:test`, zero dependencies, run with `node --test`.
 *
 * Locks in the five behaviours that matter:
 *  1. a retry storm fires on same-signature errors within the window, and reports
 *     distinctResults > 1 (proving loop.ts would not have caught it),
 *  2. a transient pair of errors does NOT fire (threshold 3),
 *  3. spaced errors beyond the window do NOT fire (rate condition),
 *  4. a todo regression fires immediately,
 *  5. a stall fires only with enough calls between unchanged snapshots — quiet waiting does not.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  detectRetryStorms,
  detectGoalDrift,
  detectAttention,
  describeAttentionFinding,
  DEFAULT_ERROR_THRESHOLD,
} from '../src/attention.ts'
import type { DshSession, ToolEvent, TodoSnapshot } from '../../watcher/src/dsh-session.ts'

const MIN = 60_000

function errEv(seq: number, time: number, result: string, name = 'bash'): ToolEvent {
  return {
    seq,
    turn: 0,
    step: 0,
    callId: `call_${seq}`,
    name,
    argsRaw: '{"command":"curl api"}',
    resultText: result,
    resultBytes: result.length,
    isError: true,
    hasResult: true,
    time,
  } as ToolEvent
}

function okEv(seq: number, time: number): ToolEvent {
  return { ...errEv(seq, time, 'ok'), isError: false, argsRaw: `{"command":"step ${seq}"}` } as ToolEvent
}

function todo(seq: number, time: number, completed: number, total = 5): TodoSnapshot {
  return { seq, time, completed, total }
}

function session(events: ToolEvent[], todos: TodoSnapshot[] = [], id = 'test'): DshSession {
  return { id, version: 4, path: '/dev/null', events, todos, unknownTypes: new Map() }
}

test('retry storm fires on 3 same-signature errors with distinct results', () => {
  const events = [
    errEv(1, 0 * MIN, '429 quota'),
    errEv(2, 1 * MIN, '429 rate window'),
    errEv(3, 2 * MIN, '500 server'),
  ]
  const findings = detectRetryStorms('s', events)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].totalErrors, 3)
  assert.equal(findings[0].distinctResults, 3)
  assert.ok(findings[0].distinctResults > 1, 'distinct results = loop.ts would not fire')
})

test('two transient errors do not fire', () => {
  const findings = detectRetryStorms('s', [errEv(1, 0, 'a'), errEv(2, MIN, 'b')])
  assert.equal(findings.length, 0)
})

test('spaced errors beyond the window do not fire', () => {
  const events = [errEv(1, 0, 'a'), errEv(2, 20 * MIN, 'b'), errEv(3, 40 * MIN, 'c')]
  assert.equal(DEFAULT_ERROR_THRESHOLD, 3)
  assert.equal(detectRetryStorms('s', events).length, 0)
})

test('successful same-signature calls never trigger retry storm', () => {
  const events = [okEv(1, 0), okEv(2, MIN), okEv(3, 2 * MIN)]
  assert.equal(detectRetryStorms('s', events).length, 0)
})

test('todo regression fires immediately', () => {
  const todos = [todo(10, 0 * MIN, 3), todo(20, 1 * MIN, 2)]
  const findings = detectGoalDrift('s', todos, [])
  assert.equal(findings.length, 1)
  assert.equal(findings[0].subtype, 'regression')
  assert.equal(findings[0].completedBefore, 3)
  assert.equal(findings[0].completedAfter, 2)
})

test('stall fires with many calls across unchanged snapshots', () => {
  const todos = [todo(1, 0, 2), todo(500, 5 * MIN, 2), todo(1000, 10 * MIN, 2)]
  const events = Array.from({ length: 60 }, (_, i) => okEv(i + 2, i * 10_000))
  const findings = detectGoalDrift('s', todos, events)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].subtype, 'stall')
  assert.ok(findings[0].callsBetween >= 50)
})

test('quiet waiting across unchanged snapshots does not fire', () => {
  const todos = [todo(1, 0, 2), todo(2, 5 * MIN, 2), todo(3, 10 * MIN, 2)]
  const findings = detectGoalDrift('s', todos, [])
  assert.equal(findings.length, 0)
})

test('progress resets the stall run', () => {
  const todos = [todo(1, 0, 2), todo(2, 5 * MIN, 3), todo(3, 10 * MIN, 3)]
  const events = Array.from({ length: 60 }, (_, i) => okEv(i + 2, i * 10_000))
  assert.equal(detectGoalDrift('s', todos, events).length, 0)
})

test('detectAttention combines both and reports counts', () => {
  const s = session(
    [errEv(1, 0, 'x'), errEv(2, MIN, 'y'), errEv(3, 2 * MIN, 'z')],
    [todo(10, 0, 3), todo(20, MIN, 1)],
    'sess1',
  )
  const res = detectAttention(s)
  assert.equal(res.findings.length, 2)
  assert.equal(res.errorsSeen, 3)
  assert.equal(res.todosSeen, 2)
  for (const f of res.findings) assert.ok(describeAttentionFinding(f).length > 10)
})
