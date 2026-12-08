#!/usr/bin/env node
/**
 * observer-capture — unified CLI for capture record / redact / replay.
 *
 *   observer-capture record [--upstream URL] [--listen-port 8787] [--out DIR]
 *   observer-capture redact --in SRC_DIR --out DEST_DIR [--json]
 *   observer-capture replay --dir CAPTURE_DIR [--timing]
 */

import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { startTap, redactCapture, startReplayServer } from '../dist/index.js'

const DEFAULT_UPSTREAM = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com'

function arg(argv, name, fallback) {
  const i = argv.indexOf(`--${name}`)
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback
}
const flag = (argv, name) => argv.includes(`--${name}`)

function usage() {
  process.stdout.write(
    [
      'usage: observer-capture <record|redact|replay> [options]',
      '',
      '  record  [--upstream URL] [--listen-host 127.0.0.1] [--listen-port 8787] [--out ./observer-data/captures] [--no-rewrite-host] [--insecure-tls]',
      '  redact  --in SRC_DIR --out DEST_DIR [--json]',
      '  replay  --dir CAPTURE_DIR [--timing]',
      '',
    ].join('\n'),
  )
}

async function isCaptureDir(dir) {
  try {
    const s = await stat(join(dir, 'meta.json'))
    return s.isFile()
  } catch {
    return false
  }
}

async function cmdRecord(argv) {
  const upstream = arg(argv, 'upstream', DEFAULT_UPSTREAM)
  const listenHost = arg(argv, 'listen-host', '127.0.0.1')
  const listenPort = Number(arg(argv, 'listen-port', '8787'))
  const outDir = arg(argv, 'out', './observer-data/captures')

  const tap = await startTap({
    upstreamOrigin: upstream,
    listenHost,
    listenPort,
    outDir,
    rewriteHost: !flag(argv, 'no-rewrite-host'),
    tlsRejectUnauthorized: !flag(argv, 'insecure-tls'),
  })

  console.log(`observer-capture record listening on ${tap.origin} -> ${upstream}`)
  console.log(`captures: ${tap.outDir}`)
  console.log('Ctrl-C to stop.')

  let stopping = false
  const shutdown = async (signal) => {
    if (stopping) return
    stopping = true
    console.log(`\n${signal}: stopping; ${tap.captureIds().length} capture(s) recorded.`)
    await tap.stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

async function cmdRedact(argv) {
  const srcRaw = arg(argv, 'in', '')
  const destRaw = arg(argv, 'out', '')
  const asJson = flag(argv, 'json')
  if (!srcRaw || !destRaw) {
    process.stderr.write('observer-capture redact: --in and --out are required\n')
    process.exit(2)
  }
  const src = resolve(srcRaw)
  const dest = resolve(destRaw)
  const reports = []

  if (await isCaptureDir(src)) {
    reports.push({ id: '.', report: await redactCapture(src, dest) })
  } else {
    const entries = await readdir(src, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const subSrc = join(src, entry.name)
      if (!(await isCaptureDir(subSrc))) continue
      const subDest = join(dest, entry.name)
      reports.push({ id: entry.name, report: await redactCapture(subSrc, subDest) })
    }
  }

  if (reports.length === 0) {
    process.stderr.write(`observer-capture redact: no captures (meta.json) found under ${src}\n`)
    process.exit(1)
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ src, dest, count: reports.length, reports }, null, 2)}\n`)
    return
  }

  console.log(`Redacted ${reports.length} capture(s): ${src} -> ${dest}`)
  for (const { id, report } of reports) {
    const headers = report.redactedHeaders.length
    const secrets = report.bodyRedactions.reduce((n, h) => n + h.count, 0)
    console.log(`  ${id}: ${headers} header(s) redacted, ${secrets} body secret hit(s)`)
  }
}

async function cmdReplay(argv) {
  const dirRaw = arg(argv, 'dir', '')
  if (!dirRaw) {
    process.stderr.write('observer-capture replay: --dir is required\n')
    process.exit(2)
  }
  const dir = resolve(dirRaw)
  const timing = flag(argv, 'timing')
  const handle = await startReplayServer(dir, { timing })
  console.log(`observer-capture replay serving ${dir} on ${handle.origin} (timing=${timing})`)
  console.log('Ctrl-C to stop.')

  let stopping = false
  const shutdown = async (signal) => {
    if (stopping) return
    stopping = true
    console.log(`\n${signal}: stopping replay server.`)
    await handle.stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

const [sub, ...rest] = process.argv.slice(2)
if (!sub || sub === '--help' || sub === '-h') {
  usage()
  process.exit(0)
}
if (sub === 'record') await cmdRecord(rest)
else if (sub === 'redact') await cmdRedact(rest)
else if (sub === 'replay') await cmdReplay(rest)
else {
  process.stderr.write(`observer-capture: unknown subcommand '${sub}'\n`)
  usage()
  process.exit(2)
}
