/**
 * Reader for Claude Code session logs (`~/.claude/projects/<slug>/<session-id>.jsonl`).
 *
 * Translates Claude Code's JSONL transcript into Observer's normalised `DshSession` shape so
 * all detectors (`loop`, `attention`, `cost`) run identically across harnesses.
 *
 * @module @observer/watcher/claude-session
 */

import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { DshSession, ToolEvent, TodoSnapshot } from './dsh-session.ts'

const KNOWN = new Set([
  'user',
  'assistant',
  'system',
  'summary',
  'progress',
  'attachment',
  'file-history-snapshot',
  'last-prompt',
  'mode',
  'permission-mode',
  'atis-latch',
  'ai-title',
  'api-request-shape',
  'api-request-blob',
  'api-request',
  'queue-operation',
  'pr-link',
])

interface ClaudeBlock {
  type?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: unknown
  is_error?: boolean
  text?: string
}

function extractResultText(content: unknown): { text: string; bytes: number } {
  if (typeof content === 'string') {
    return { text: content, bytes: Buffer.byteLength(content, 'utf8') }
  }
  if (Array.isArray(content)) {
    let text = ''
    let bytes = 0
    for (const block of content as ClaudeBlock[]) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        text += block.text
        bytes += Buffer.byteLength(block.text, 'utf8')
      } else if (block !== null && typeof block === 'object') {
        const s = JSON.stringify(block)
        bytes += Buffer.byteLength(s, 'utf8')
      }
    }
    return { text, bytes }
  }
  if (content !== null && content !== undefined) {
    const s = JSON.stringify(content)
    return { text: s, bytes: Buffer.byteLength(s, 'utf8') }
  }
  return { text: '', bytes: 0 }
}

function parseTimestamp(ts: unknown): number {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

/** Decode one Claude Code `.jsonl` session file into a normalised `DshSession`. */
export async function readClaudeSession(path: string): Promise<DshSession> {
  let id = basename(path, '.jsonl')
  let cwd: string | undefined
  let turn = 0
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

      if (typeof rec.sessionId === 'string' && rec.sessionId) id = rec.sessionId
      if (cwd === undefined && typeof rec.cwd === 'string' && rec.cwd) cwd = rec.cwd

      const time = parseTimestamp(rec.timestamp)
      const message = rec.message as { role?: string; content?: unknown } | undefined
      const content = message?.content

      if (type === 'assistant' && Array.isArray(content)) {
        turn += 1
        let step = 0
        for (const block of content as ClaudeBlock[]) {
          if (block?.type !== 'tool_use') continue
          step += 1
          const callId = String(block.id ?? `claude-${seq}-${step}`)
          const name = String(block.name ?? '')
          const argsRaw = typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {})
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
            ...(typeof rec.cwd === 'string' ? { cwd: rec.cwd } : {}),
          }
          pending.set(callId, { index: events.length })
          events.push(ev)

          if (name === 'TodoWrite' && block.input && typeof block.input === 'object') {
            const list = (block.input as { todos?: Array<{ status?: string }> }).todos
            if (Array.isArray(list)) {
              todos.push({
                seq,
                time,
                completed: list.filter((t) => t?.status === 'completed').length,
                total: list.length,
              })
            }
          }
        }
        continue
      }

      if (type === 'user' && Array.isArray(content)) {
        for (const block of content as ClaudeBlock[]) {
          if (block?.type !== 'tool_result') continue
          const callId = String(block.tool_use_id ?? '')
          const hit = pending.get(callId)
          if (hit === undefined) continue
          const target = events[hit.index]
          if (target === undefined) continue
          const { text, bytes } = extractResultText(block.content)
          events[hit.index] = {
            ...target,
            resultText: text,
            resultBytes: bytes,
            isError: block.is_error === true,
            hasResult: true,
          }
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
    origin: 'claude-code',
    path,
    events,
    todos,
    unknownTypes,
  }
}

/** Find every `.jsonl` session file under a Claude Code projects root (`~/.claude/projects`). */
export async function listClaudeSessionFiles(root: string): Promise<string[]> {
  const out: string[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 4) return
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
