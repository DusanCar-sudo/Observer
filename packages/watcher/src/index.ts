/**
 * Unified session-log watcher across harnesses (DSH, Claude Code, Codex).
 *
 * @module @observer/watcher
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { listDshSessionFiles, readDshSession, type DshSession } from './dsh-session.ts'
import { listClaudeSessionFiles, readClaudeSession } from './claude-session.ts'
import { listCodexSessionFiles, readCodexSession } from './codex-session.ts'

export * from './dsh-session.ts'
export * from './claude-session.ts'
export * from './codex-session.ts'

export type SessionSource = 'dsh' | 'claude' | 'codex'

export interface SessionEntry {
  readonly source: SessionSource
  readonly path: string
}

export function defaultRootFor(source: SessionSource): string {
  const home = homedir()
  if (source === 'dsh') return join(home, '.dsh', 'sessions')
  if (source === 'claude') return join(home, '.claude', 'projects')
  return join(home, '.codex', 'sessions')
}

export async function listSessionsBySource(
  source: SessionSource | 'all',
  rootOverride?: string,
): Promise<SessionEntry[]> {
  const sources: SessionSource[] = source === 'all' ? ['dsh', 'claude', 'codex'] : [source]
  const out: SessionEntry[] = []
  for (const s of sources) {
    const root = rootOverride && source !== 'all' ? rootOverride : defaultRootFor(s)
    const files =
      s === 'dsh'
        ? await listDshSessionFiles(root)
        : s === 'claude'
          ? await listClaudeSessionFiles(root)
          : await listCodexSessionFiles(root)
    for (const path of files) out.push({ source: s, path })
  }
  return out
}

export async function readSession(entry: SessionEntry): Promise<DshSession> {
  if (entry.source === 'dsh') return readDshSession(entry.path)
  if (entry.source === 'claude') return readClaudeSession(entry.path)
  return readCodexSession(entry.path)
}
