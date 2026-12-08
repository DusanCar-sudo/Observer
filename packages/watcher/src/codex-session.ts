/**
 * Reader for Codex CLI session logs (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 *
 * Translates Codex's JSONL rollout transcript into Observer's normalised `DshSession` shape so
 * all detectors (`loop`, `attention`, `cost`) run identically across harnesses.
 *
 * @module @observer/watcher/codex-session
 */

import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { DshSession, ToolEvent, TodoSnapshot } from './dsh-session.ts'

const KNOWN = new Set([
  'session_meta',
  'event_msg',
  'response_item',
  'world_state',
  'turn_context',
  'token_usage_record',
  'compacted',
])

function parseTimestamp(ts: unknown): number {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function inferErrorFromOutput(output: string, explicitError?: boolean): boolean {
  if (explicitError === true) return true
  if (!output) return false
  if (/^Process exited with code [1-9]\d*/m.test(output)) return true
  if (/^Exit code:\s*[1-9]\d*/m.test(output)) return true
  if (output.startsWith('Error:') || output.startsWith('error:')) return true
  return false
}

/** Decode one Codex `.jsonl` session file into a normalised `DshSession`. */
export async function readCodexSession(path: string): Promise<DshSession> {
  let id = basename(path, '.jsonl')
  let cwd: string | undefined
  let turn = 0
  let step = 0
  let seq = 0

  const pending = new Map<string, { index: number }>()
  const events: ToolEvent[] = []
  const todos: TodoSnapshot[] = []
  const unknownTypes = new Map<string, number>()

  const stream = createReadStream(path, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const line of rl) {
      if (!line.trim()) continue
      seq += 1
      let rec: Record<string, unknown>
      try {
        rec = JSON.parse(line) as Record<string, unknown>
      } catch {
        unknownTypes.set('(unparseable)', (unknownTypes.get('(unparseable)') ?? 0) + 1)
        continue
      }

      const type = String(rec.type ?? '')
      if (type && !KNOWN.has(type)) {
        unknownTypes.set(type, (unknownTypes.get(type) ?? 0) + 1)
      }

      const time = parseTimestamp(rec.timestamp)
      const payload = (rec.payload ?? {}) as Record<string, unknown>

      if (type === 'session_meta') {
        if (typeof payload.id === 'string' && payload.id) id = payload.id
        else if (typeof payload.session_id === 'string' && payload.session_id) id = payload.session_id
        if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
        continue
      }

      if (type === 'turn_context') {
        turn += 1
        step = 0
        if (cwd === undefined && typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
        continue
      }

      if (type !== 'response_item') continue

      const pType = String(payload.type ?? '')
      if (pType === 'function_call' || pType === 'custom_tool_call') {
        step += 1
        const callId = String(payload.call_id ?? payload.id ?? `codex-${seq}`)
        const name = String(payload.name ?? '')
        const rawArgs = payload.arguments ?? payload.input ?? {}
        const argsRaw = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)
        const ev: ToolEvent = {
          seq,
          turn,
          step,
          callId,
          name,
          argsRaw,
          resultText: '',
          resultBytes: 0,
          isError: false,
          time,
          hasResult: false,
          ...(cwd === undefined ? {} : { cwd }),
        }
        pending.set(callId, { index: events.length })
        events.push(ev)

        if (name === 'update_plan') {
          try {
            const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
            const plan = (parsed as { plan?: Array<{ status?: string }> })?.plan
            if (Array.isArray(plan)) {
              todos.push({
                seq,
                time,
                completed: plan.filter((t) => t?.status === 'completed').length,
                total: plan.length,
              })
            }
          } catch {
            // ignore malformed plan args
          }
        }
        continue
      }

      if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
        const callId = String(payload.call_id ?? '')
        const hit = pending.get(callId)
        if (hit === undefined) continue
        const target = events[hit.index]
        if (target === undefined) continue
        const outRaw = payload.output
        const text = typeof outRaw === 'string' ? outRaw : JSON.stringify(outRaw ?? '')
        const bytes = Buffer.byteLength(text, 'utf8')
        events[hit.index] = {
          ...target,
          resultText: text,
          resultBytes: bytes,
          isError: inferErrorFromOutput(text, payload.is_error === true),
          hasResult: true,
        }
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  return {
    id,
    version: 1,
    ...(cwd === undefined ? {} : { cwd }),
    origin: 'codex',
    path,
    events,
    todos,
    unknownTypes,
  }
}

/** Find every `.jsonl` session file under a Codex sessions root (`~/.codex/sessions`). */
export async function listCodexSessionFiles(root: string): Promise<string[]> {
  const out: string[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 5) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
      } else if (entry.name.endsWith('.jsonl')) {
        out.push(full)
      }
    }
  }

  await walk(root, 0)
  return out.sort()
}
