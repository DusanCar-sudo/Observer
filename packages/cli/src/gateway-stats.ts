/**
 * Fetch and format live statistics from an Observer gateway `--stats-port` endpoint.
 *
 * @module @observer/cli/gateway-stats
 */

export interface GatewayStatsSnapshot {
  readonly origin?: string
  readonly stats: {
    readonly exchanges: number
    readonly forwarded: number
    readonly refused: Record<string, number>
    readonly responsesComplete: number
    readonly responsesTruncated: number
    readonly clientAborted: number
    readonly upstreamConnectFailed: number
    readonly captureErrors: number
    readonly misdialectVerdicts: number
  }
  readonly openSockets?: { readonly clients: number; readonly upstreams: number }
  readonly capturesRecorded?: number
  readonly timestamp?: string
}

export async function fetchGatewayStats(url: string, timeoutMs = 2000): Promise<GatewayStatsSnapshot | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) return null
    return (await res.json()) as GatewayStatsSnapshot
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export function formatGatewayStats(snap: GatewayStatsSnapshot): string {
  const s = snap.stats
  const refusedCount = Object.values(s.refused ?? {}).reduce((a, b) => a + b, 0)
  const parts = [
    `exchanges=${s.exchanges}`,
    `forwarded=${s.forwarded}`,
    `complete=${s.responsesComplete}`,
    `truncated=${s.responsesTruncated}`,
    `refused=${refusedCount}`,
    `captureErrors=${s.captureErrors}`,
    `misdialect=${s.misdialectVerdicts}`,
  ]
  if (snap.openSockets) {
    parts.push(`sockets=${snap.openSockets.clients}/${snap.openSockets.upstreams}`)
  }
  if (snap.capturesRecorded !== undefined) {
    parts.push(`captures=${snap.capturesRecorded}`)
  }
  return `gateway (${snap.origin ?? 'live'}): ${parts.join('  ')}`
}
