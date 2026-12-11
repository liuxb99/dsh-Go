#!/usr/bin/env node
/**
 * R07-C2 driver: duplicate-dispatch dedup across processes and interruption
 * behaviour, with the real DirectWork node and real DSH engine sessions.
 *
 *   node scripts/r07-c2-dedup-recovery.mjs
 *
 * Part A - node-level dispatch idempotency (cross-process):
 *   two separate OS processes submit the same dispatch_id; the node returns
 *   the same Work and executes it once; a changed payload is a 409; after a
 *   node restart the same dispatch still maps to the finished Work (no re-run).
 *
 * Part B - restart while a Work is running:
 *   the node is stopped mid-run and restarted on the same data directory; the
 *   Work is recovered as failed, an automatic retry is refused (no confirmed
 *   failed exit), and the orphaned DSH child is found and killed. This shows
 *   there is no second parallel session but also no safe automatic re-claim.
 *
 * Part C - plugin-level dedup across two real DSH processes:
 *   two DSH engine processes share one durable dedup store and the same
 *   dispatch id; only the first opens a session.
 *
 * Part D - session continuation:
 *   the session from Part C is resumed by id for a follow-up turn (same
 *   session id, no second session).
 *
 * Evidence: /tmp/r07-c2/evidence.json (override with R07_C2_EVIDENCE_DIR).
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { DirectWorkClient } = require('../lib/directwork/client.cjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const BASE_DIR = process.env.R07_C2_EVIDENCE_DIR ?? '/tmp/r07-c2'
const NODE_PORT = Number(process.env.DIRECTWORK_PORT ?? 8787)
const NODE_BASE = `http://127.0.0.1:${NODE_PORT}`
const REGISTRY = process.env.DIRECTWORK_HARNESS_REGISTRY
  ?? '/root/workspace/DirectWork/configs/harness-unified-registry.json'
const NODE_BIN = process.env.DIRECTWORK_NODE_BIN
  ?? ['/tmp/dw-build-matrix/directwork-node-linux-arm64', '/tmp/directwork-node'].find((path) => existsSync(path))
const CLIENT_PATH = join(ROOT, 'lib/directwork/client.cjs')
const OVERLAY_TEMPLATE = join(ROOT, 'probes/dispatch-probe/r07-overlay.example.yml')

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function pidCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim()
  } catch {
    return ''
  }
}

function freePort() {
  return NODE_PORT
}

async function startNode(dataDir, logFile) {
  const child = spawn(
    NODE_BIN,
    ['-listen', `127.0.0.1:${NODE_PORT}`, '-workers', '1', '-data', dataDir],
    {
      env: {
        ...process.env,
        DIRECTWORK_SUPABASE_EXECUTION_ONLY: '1',
        DIRECTWORK_NODE_ID: 'R07C2NODE',
        DIRECTWORK_HARNESS_REGISTRY: REGISTRY
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  const log = []
  child.stdout.on('data', (chunk) => log.push(String(chunk)))
  child.stderr.on('data', (chunk) => log.push(String(chunk)))
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`${NODE_BASE}/v1/node/status`)
      if (response.status === 200) {
        if (logFile !== undefined) await writeFile(logFile, log.join(''))
        return child
      }
    } catch {
      // not listening yet
    }
    await sleep(100)
  }
  child.kill('SIGKILL')
  throw new Error(`directwork-node did not become ready on ${NODE_BASE}`)
}

async function stopNode(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolveExit) => child.once('exit', resolveExit))
}

async function writeSubmitHelper() {
  const path = join(BASE_DIR, 'submit.cjs')
  await writeFile(path, `'use strict'
const { DirectWorkClient } = require(${JSON.stringify(CLIENT_PATH)})
const [baseUrl, dispatchId, command, cwd] = process.argv.slice(2)
const client = new DirectWorkClient({ baseUrl })
client.submit({ dispatchId, script: command, cwd, timeoutSec: 300 })
  .then((work) => { console.log(JSON.stringify({ ok: true, work })); process.exit(0) })
  .catch((error) => {
    console.log(JSON.stringify({ ok: false, code: error.code, statusCode: error.statusCode, message: error.message }))
    process.exit(0)
  })
`)
  return path
}

async function submitFromAnotherProcess(helper, { dispatchId, command, cwd }) {
  const output = execFileSync(process.execPath, [helper, NODE_BASE, dispatchId, command, cwd], { encoding: 'utf8' })
  return JSON.parse(output.trim().split('\n').at(-1))
}

async function writeWork(dir, { taskFile, resultFile, outFile, overlayFile, extraConfig = '' }) {
  await mkdir(dir, { recursive: true })
  const template = await readFile(OVERLAY_TEMPLATE, 'utf8')
  const overlay = template
    .replaceAll('__ROOT__', ROOT)
    .replaceAll('__TASK_FILE__', taskFile)
    .replaceAll('__RESULT_FILE__', resultFile)
    .replaceAll('__OUT_FILE__', outFile)
    .replaceAll('__EXTRA_PROBE_CONFIG__', extraConfig)
  await writeFile(overlayFile, overlay)
}

async function writeTask(path, { taskId, dispatchId, payload }) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify({ taskId, dispatchId, leaseId: `local-lease-${taskId}`, payload }, null, 2)}\n`)
}

async function writeRunScript(path, { overlayFile, runsLog }) {
  await writeFile(path, `#!/bin/sh\necho "run $(date -u +%FT%TZ) overlay=${overlayFile}" >> ${runsLog}\nexec dsh --profile headless --patch ${overlayFile} dispatch-probe\n`)
  execFileSync('chmod', ['+x', path])
}

async function waitTerminal(client, workId, timeoutMs = 360_000) {
  const started = Date.now()
  let work
  while (Date.now() - started < timeoutMs) {
    work = await client.getWork(workId)
    if (['succeeded', 'failed', 'timed_out', 'cancelled'].includes(work.status)) return work
    await sleep(500)
  }
  throw new Error(`work ${workId} did not finish: ${work?.status}`)
}

async function waitForJsonFile(path, timeoutMs = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'))
      if (parsed.sessionId) return parsed
    } catch {
      // not written yet
    }
    await sleep(250)
  }
  throw new Error(`no partial evidence at ${path}`)
}

async function runDshProbe(overlayFile, logFile) {
  // stdin stays open with no task text: the headless app never starts its own
  // turn, so it cannot dispose the agent the probe is driving.
  const child = spawn('dsh', ['--profile', 'headless', '--patch', overlayFile, '-'], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const log = []
  child.stdout.on('data', (chunk) => log.push(String(chunk)))
  child.stderr.on('data', (chunk) => log.push(String(chunk)))
  const timer = setTimeout(() => child.kill('SIGKILL'), 300_000)
  const exitCode = await new Promise((resolveExit) => child.once('exit', (code) => resolveExit(code)))
  clearTimeout(timer)
  await writeFile(logFile, log.join(''))
  return { exitCode, log: log.join('') }
}

function countRuns(runsLog) {
  if (!existsSync(runsLog)) return 0
  const text = execFileSync('sh', ['-c', `grep -c . ${JSON.stringify(runsLog)} || true`], { encoding: 'utf8' }).trim()
  return Number(text || 0)
}

async function main() {
  if (NODE_BIN === undefined) throw new Error('no directwork-node binary')
  await mkdir(BASE_DIR, { recursive: true })
  const evidence = { round: 'R07-C2', startedAt: new Date().toISOString(), port: freePort() }
  const client = new DirectWorkClient({ baseUrl: NODE_BASE })
  const helper = await writeSubmitHelper()
  const nodes = []

  try {
    // ------------------------------------------------------------------ Part A
    const dataA = await mkdtemp(join(tmpdir(), 'r07c2-a-'))
    let node = await startNode(dataA)
    nodes.push(node)
    const partA = { dataDir: dataA, dispatchId: 'r07-c2-dedup-A' }
    const dirA = join(BASE_DIR, 'A')
    const taskA = join(dirA, 'task.json')
    const runsA = join(dirA, 'runs.log')
    const overlayA = join(dirA, 'overlay.yml')
    await writeTask(taskA, {
      taskId: 'r07c2-a',
      dispatchId: partA.dispatchId,
      payload: {
        schema: 'dsh-directwork.dispatch.v1',
        instruction: '請用繁體中文一句話回答：台灣的首都是哪裡？',
        cwd: dirA
      }
    })
    await writeWork(dirA, {
      taskFile: taskA,
      resultFile: join(dirA, 'result.json'),
      outFile: join(dirA, 'probe-evidence.json'),
      overlayFile: overlayA
    })
    const runA = join(dirA, 'run.sh')
    await writeRunScript(runA, { overlayFile: overlayA, runsLog: runsA })
    const commandA = `sh ${runA}`

    partA.submit1 = await submitFromAnotherProcess(helper, { dispatchId: partA.dispatchId, command: commandA, cwd: dirA })
    partA.submit2 = await submitFromAnotherProcess(helper, { dispatchId: partA.dispatchId, command: commandA, cwd: dirA })
    partA.sameWorkId = partA.submit1.work?.work_id === partA.submit2.work?.work_id
    partA.workId = partA.submit1.work?.work_id
    partA.work = await waitTerminal(client, partA.workId)
    partA.events = await client.events(partA.workId)
    partA.claimedEvents = partA.events.filter((event) => event.type === 'claimed').length
    partA.executions = countRuns(runsA)
    partA.stdout = await (await fetch(`${NODE_BASE}/v1/work/${partA.workId}/stdout`)).text
    partA.conflict = await submitFromAnotherProcess(helper, { dispatchId: partA.dispatchId, command: `${commandA} --changed`, cwd: dirA })

    await stopNode(node)
    node = await startNode(dataA)
    nodes.push(node)
    partA.afterRestart = await submitFromAnotherProcess(helper, { dispatchId: partA.dispatchId, command: commandA, cwd: dirA })
    partA.afterRestartWork = await client.getWork(partA.workId)
    partA.executionsAfterRestart = countRuns(runsA)
    evidence.partA = partA
    await stopNode(node)

    // ------------------------------------------------------------------ Part B
    const dataB = await mkdtemp(join(tmpdir(), 'r07c2-b-'))
    node = await startNode(dataB)
    nodes.push(node)
    const partB = { dataDir: dataB, dispatchId: 'r07-c2-restart-B' }
    const dirB = join(BASE_DIR, 'B')
    const taskB = join(dirB, 'task.json')
    const runsB = join(dirB, 'runs.log')
    const overlayB = join(dirB, 'overlay.yml')
    const outB = join(dirB, 'probe-evidence.json')
    await writeTask(taskB, {
      taskId: 'r07c2-b',
      dispatchId: partB.dispatchId,
      payload: {
        schema: 'dsh-directwork.dispatch.v1',
        instruction: '請慢慢思考後回答：9 乘 9 等於多少？',
        cwd: dirB
      }
    })
    await writeWork(dirB, {
      taskFile: taskB,
      resultFile: join(dirB, 'result.json'),
      outFile: outB,
      overlayFile: overlayB,
      extraConfig: '        sleepBeforeDriveMs: 30000\n'
    })
    const runB = join(dirB, 'run.sh')
    await writeRunScript(runB, { overlayFile: overlayB, runsLog: runsB })
    partB.submit = await submitFromAnotherProcess(helper, { dispatchId: partB.dispatchId, command: `sh ${runB}`, cwd: dirB })
    partB.workId = partB.submit.work?.work_id
    partB.partialEvidence = await waitForJsonFile(outB)
    partB.workWhileRunning = await client.getWork(partB.workId)
    const orphanPid = partB.partialEvidence.pid
    partB.orphanPid = orphanPid
    partB.orphanCmdline = pidCmdline(orphanPid)
    partB.orphanAliveBeforeRestart = isAlive(orphanPid)
    await stopNode(node)
    node = await startNode(dataB)
    nodes.push(node)
    partB.workAfterRestart = await client.getWork(partB.workId)
    try {
      partB.retry = { ok: true, body: await client.retry(partB.workId) }
    } catch (error) {
      partB.retry = { ok: false, code: error.code, statusCode: error.statusCode, message: error.message }
    }
    partB.executions = countRuns(runsB)
    partB.orphanAliveAfterRestart = isAlive(orphanPid)
    if (partB.orphanAliveAfterRestart && pidCmdline(orphanPid).includes('dispatch-probe')) {
      try {
        process.kill(orphanPid, 'SIGKILL')
        partB.orphanKilled = true
      } catch (error) {
        partB.orphanKilled = false
        partB.orphanKillError = String(error?.message ?? error)
      }
    }
    await sleep(500)
    partB.orphanAliveAfterKill = isAlive(orphanPid)
    evidence.partB = partB
    await stopNode(node)

    // ------------------------------------------------------------------ Part C
    const partC = { dispatchId: 'r07-c2-plugin-dedup-C' }
    const storeFile = join(BASE_DIR, 'dedup-store.json')
    const dirC = join(BASE_DIR, 'C')
    const taskC = join(dirC, 'task.json')
    await writeTask(taskC, {
      taskId: 'r07c2-c',
      dispatchId: partC.dispatchId,
      payload: {
        schema: 'dsh-directwork.dispatch.v1',
        instruction: '請用繁體中文一句話回答：1 加 1 等於多少？',
        cwd: dirC
      }
    })
    const overlayC1 = join(dirC, 'overlay-1.yml')
    const overlayC2 = join(dirC, 'overlay-2.yml')
    for (const [index, overlay] of [overlayC1, overlayC2].entries()) {
      await writeWork(dirC, {
        taskFile: taskC,
        resultFile: join(dirC, `result-${index + 1}.json`),
        outFile: join(dirC, `probe-${index + 1}.json`),
        overlayFile: overlay,
        extraConfig: `        dedupStoreFile: ${storeFile}\n`
      })
    }
    const firstRun = await runDshProbe(overlayC1, join(dirC, 'stdout-1.log'))
    partC.firstRun = { exitCode: firstRun.exitCode, evidence: JSON.parse(await readFile(join(dirC, 'probe-1.json'), 'utf8')) }
    const secondRun = await runDshProbe(overlayC2, join(dirC, 'stdout-2.log'))
    partC.secondRun = { exitCode: secondRun.exitCode, evidence: JSON.parse(await readFile(join(dirC, 'probe-2.json'), 'utf8')) }
    partC.store = JSON.parse(await readFile(storeFile, 'utf8'))
    partC.firstSessionId = partC.firstRun.evidence.sessionId
    partC.secondSessionId = partC.secondRun.evidence.sessionId ?? null
    partC.onlyOneSession = Boolean(partC.firstSessionId) && partC.secondSessionId === null
    evidence.partC = partC

    // ------------------------------------------------------------------ Part D
    const partD = { dispatchId: 'r07-c2-resume-D', resumedFrom: partC.firstSessionId }
    const dirD = dirC
    const taskD = join(dirD, 'task.json')
    await writeTask(taskD, {
      taskId: 'r07c2-d',
      dispatchId: partD.dispatchId,
      payload: {
        schema: 'dsh-directwork.dispatch.v1',
        instruction: '請用繁體中文一句話回答：3 加 3 等於多少？',
        cwd: dirD,
        resume_session_id: partC.firstSessionId
      }
    })
    const overlayD = join(dirD, 'overlay.yml')
    await writeWork(dirD, {
      taskFile: taskD,
      resultFile: join(dirD, 'result.json'),
      outFile: join(dirD, 'probe.json'),
      overlayFile: overlayD
    })
    const runD = await runDshProbe(overlayD, join(dirD, 'stdout.log'))
    partD.exitCode = runD.exitCode
    partD.evidence = JSON.parse(await readFile(join(dirD, 'probe.json'), 'utf8'))
    partD.sameSession = partD.evidence.sessionId === partC.firstSessionId
    evidence.partD = partD
  } finally {
    for (const node of nodes) await stopNode(node).catch(() => {})
    evidence.finishedAt = new Date().toISOString()
    await writeFile(join(BASE_DIR, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  }

  const summary = {
    partA: {
      dispatchId: evidence.partA.dispatchId,
      workId: evidence.partA.workId,
      sameWorkId: evidence.partA.sameWorkId,
      status: evidence.partA.work?.status,
      exitCode: evidence.partA.work?.exit_code,
      claimedEvents: evidence.partA.claimedEvents,
      executions: evidence.partA.executions,
      executionsAfterRestart: evidence.partA.executionsAfterRestart,
      conflict: evidence.partA.conflict
    },
    partB: {
      dispatchId: evidence.partB.dispatchId,
      workId: evidence.partB.workId,
      sessionId: evidence.partB.partialEvidence?.sessionId,
      statusAfterRestart: evidence.partB.workAfterRestart?.status,
      retry: evidence.partB.retry,
      executions: evidence.partB.executions,
      orphanPid: evidence.partB.orphanPid,
      orphanAliveBeforeRestart: evidence.partB.orphanAliveBeforeRestart,
      orphanAliveAfterRestart: evidence.partB.orphanAliveAfterRestart,
      orphanAliveAfterKill: evidence.partB.orphanAliveAfterKill
    },
    partC: {
      dispatchId: evidence.partC.dispatchId,
      firstSessionId: evidence.partC.firstSessionId,
      secondSessionId: evidence.partC.secondSessionId,
      onlyOneSession: evidence.partC.onlyOneSession,
      secondStats: evidence.partC.secondRun.evidence.stats
    },
    partD: {
      dispatchId: evidence.partD.dispatchId,
      resumedFrom: evidence.partD.resumedFrom,
      sessionId: evidence.partD.evidence.sessionId,
      sameSession: evidence.partD.sameSession,
      outcome: evidence.partD.evidence.outcomes?.[0] ?? null,
      reply: evidence.partD.evidence.drive?.lastMessage
    },
    evidence: join(BASE_DIR, 'evidence.json')
  }
  console.log(JSON.stringify(summary, null, 2))
}

main().catch((error) => {
  console.error(`[driver] FAILED: ${error?.stack ?? error}`)
  process.exit(1)
})
