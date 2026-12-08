/**
 * Alert notifications for Observer findings — desktop OSD (`notify-send`) and Telegram Bot API.
 *
 * Observe-only: notifications are purely outbound and never mutate agent state. Failures are
 * returned in the result rather than crashing a scan.
 *
 * @module @observer/cli/notify
 */

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface NotifyOptions {
  readonly osd?: boolean
  readonly telegram?: boolean
  readonly telegramToken?: string
  readonly telegramChatId?: string
  readonly dryRun?: boolean
}

export interface NotifyResult {
  readonly osdSent: boolean
  readonly telegramSent: boolean
  readonly errors: string[]
  readonly message: string
}

export async function resolveTelegramCredentials(
  opts: { telegramToken?: string; telegramChatId?: string } = {},
): Promise<{ token?: string; chatId?: string }> {
  let token = opts.telegramToken ?? process.env.OBSERVER_TELEGRAM_BOT_TOKEN ?? process.env.TELEGRAM_BOT_TOKEN
  let chatId = opts.telegramChatId ?? process.env.OBSERVER_TELEGRAM_CHAT_ID ?? process.env.TELEGRAM_CHAT_ID
  if (token && chatId) return { token, chatId }

  try {
    const raw = await readFile(join(homedir(), '.aura', 'keys.json'), 'utf8')
    const keys = JSON.parse(raw) as Record<string, unknown>
    if (!token && typeof keys.TELEGRAM_BOT_TOKEN === 'string') token = keys.TELEGRAM_BOT_TOKEN
    if (!chatId && typeof keys.TELEGRAM_CHAT_ID === 'string') chatId = keys.TELEGRAM_CHAT_ID
  } catch {
    // keys.json optional
  }
  return {
    ...(token ? { token } : {}),
    ...(chatId ? { chatId } : {}),
  }
}

export async function sendOsd(title: string, body: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn('notify-send', ['-a', 'Observer', '-u', 'normal', title, body], {
      stdio: 'ignore',
    })
    child.on('error', (err) => resolve({ ok: false, error: `notify-send: ${err.message}` }))
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true })
      else resolve({ ok: false, error: `notify-send exited ${String(code)}` })
    })
  })
}

export async function sendTelegram(
  title: string,
  body: string,
  token: string,
  chatId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: `${title}\n${body}`,
        disable_web_page_preview: true,
      }),
    })
    if (!res.ok) {
      return { ok: false, error: `telegram HTTP ${res.status}` }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: `telegram: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export async function notifyFindings(
  title: string,
  lines: readonly string[],
  opts: NotifyOptions = {},
): Promise<NotifyResult> {
  const body = lines.slice(0, 8).join('\n') + (lines.length > 8 ? `\n… +${lines.length - 8} more` : '')
  const message = `${title}\n${body}`
  const errors: string[] = []
  let osdSent = false
  let telegramSent = false

  if (opts.dryRun) {
    return { osdSent: Boolean(opts.osd), telegramSent: Boolean(opts.telegram), errors, message }
  }

  if (opts.osd) {
    const res = await sendOsd(title, body)
    osdSent = res.ok
    if (!res.ok && res.error) errors.push(res.error)
  }

  if (opts.telegram) {
    const creds = await resolveTelegramCredentials(opts)
    if (!creds.token || !creds.chatId) {
      errors.push('telegram: missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID')
    } else {
      const res = await sendTelegram(title, body, creds.token, creds.chatId)
      telegramSent = res.ok
      if (!res.ok && res.error) errors.push(res.error)
    }
  }

  return { osdSent, telegramSent, errors, message }
}
