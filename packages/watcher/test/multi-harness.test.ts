import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readClaudeSession, listClaudeSessionFiles } from '../src/claude-session.ts'
import { readCodexSession, listCodexSessionFiles } from '../src/codex-session.ts'

test('readClaudeSession joins tool_use and tool_result and extracts TodoWrite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'obs-claude-'))
  try {
    const file = join(dir, 'abc123.jsonl')
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-sess-1',
        cwd: '/tmp/proj',
        timestamp: '2026-12-01T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls -la' } },
            {
              type: 'tool_use',
              id: 'tu_2',
              name: 'TodoWrite',
              input: { todos: [{ status: 'completed' }, { status: 'in_progress' }] },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-sess-1',
        timestamp: '2026-12-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'file1.txt\n', is_error: false },
            { type: 'tool_result', tool_use_id: 'tu_2', content: 'ok', is_error: false },
          ],
        },
      }),
    ]
    await writeFile(file, lines.join('\n') + '\n')

    const files = await listClaudeSessionFiles(dir)
    assert.deepEqual(files, [file])

    const sess = await readClaudeSession(file)
    assert.equal(sess.id, 'claude-sess-1')
    assert.equal(sess.origin, 'claude-code')
    assert.equal(sess.cwd, '/tmp/proj')
    assert.equal(sess.events.length, 2)
    assert.equal(sess.events[0]!.name, 'Bash')
    assert.equal(sess.events[0]!.hasResult, true)
    assert.equal(sess.events[0]!.resultText, 'file1.txt\n')
    assert.equal(sess.events[0]!.isError, false)
    assert.equal(sess.todos.length, 1)
    assert.equal(sess.todos[0]!.completed, 1)
    assert.equal(sess.todos[0]!.total, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readCodexSession joins function_call and function_call_output and infers errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'obs-codex-'))
  try {
    const file = join(dir, 'rollout-2026-12-01.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-01T12:00:00.000Z',
        payload: { id: 'codex-sess-1', cwd: '/tmp/codex-proj' },
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-01T12:00:01.000Z',
        payload: { cwd: '/tmp/codex-proj' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-01T12:00:02.000Z',
        payload: {
          type: 'function_call',
          call_id: 'fc_1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'npm test' }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-01T12:00:03.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'fc_1',
          output: 'Process exited with code 1\nFAIL src/foo.test.ts',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-01T12:00:04.000Z',
        payload: {
          type: 'function_call',
          call_id: 'fc_2',
          name: 'update_plan',
          arguments: JSON.stringify({ plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'pending' }] }),
        },
      }),
    ]
    await writeFile(file, lines.join('\n') + '\n')

    const files = await listCodexSessionFiles(dir)
    assert.deepEqual(files, [file])

    const sess = await readCodexSession(file)
    assert.equal(sess.id, 'codex-sess-1')
    assert.equal(sess.origin, 'codex')
    assert.equal(sess.cwd, '/tmp/codex-proj')
    assert.equal(sess.events.length, 2)
    assert.equal(sess.events[0]!.name, 'exec_command')
    assert.equal(sess.events[0]!.hasResult, true)
    assert.equal(sess.events[0]!.isError, true)
    assert.equal(sess.todos.length, 1)
    assert.equal(sess.todos[0]!.completed, 1)
    assert.equal(sess.todos[0]!.total, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
