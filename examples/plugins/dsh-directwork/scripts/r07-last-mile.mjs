#!/usr/bin/env node
/**
 * R07-C last-mile driver (runs OUTSIDE the DSH engine, plain Node).
 *
 *   node scripts/r07-last-mile.mjs
 *
 * 1. starts the real Go directwork-node on 127.0.0.1:8787 with a throwaway
 *    data directory (execution-only, no Supabase credential);
 * 2. submits two natural-language Works through B's real DirectWorkClient
 *    (`lib/directwork/client.cjs`), each with its own dispatch_id;
 * 3. the node's single worker slot claims Work 1, runs the DSH headless engine
 *    with probes/dispatch-probe, which opens a real session with the free
 *    model, executes the instruction and writes the terminal result;
 * 4. after Work 1 finishes the same slot automatically claims Work 2;
 * 5. when the queue is empty the driver records the idle node status and
 *    stops the node.
 *
 * No phone tap and no typing is involved. Evidence is written to
 * /tmp/r07-c/evidence/last-mile.json (override with R07_EVIDENCE_DIR).
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { DirectWorkClient } = require('../lib/directwork/client.cjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const EVIDENCE_DIR = process.env.R07_EVIDENCE_DIR ?? '/tmp/r07-c/evidence'
const NODE_PORT = Number(process.env.DIRECTWORK_PORT ?? 8787)
const NODE_BASE = `http://127.0.0.1:${NODE_PORT}`
const REGISTRY = process.env.DIRECTWORK_HARNESS_REGISTRY
  ?? '/root/workspace/DirectWork/configs/harness-unified-registry.json'
const NODE_BIN = process.env.DIRECTWORK_NODE_BIN
  ?? ['/tmp/dw-build-matrix/directwork-node-linux-arm64', '/tmp/directwork-node'].find((path) => existsSync(path))
const TASK_TIMEOUT_MS = 360_000

const TASKS = [
  {
    dispatchId: 'r07-c-lastmile-1',
    instruction: '請用繁體中文簡短回答：2 加 2 等於多少？只回答一句。'
  },
  {
    dispatchId: 'r07-c-lastmile-2',
    instruction: '請列出三個台灣城市名稱，用逗號分隔，只回答一行。'
  }
]

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

async function rawFetch(path, options) {
  const response = await fetch(`${NODE_BASE}${path}`, options)
  const text = await response.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: response.status, text, json }
}

async function waitForNode() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const { status } = await rawFetch('/v1/node/status')
      if (status === 200) return
    } catch {
      // not listening yet
    }
    await sleep(100)
  }
  throw new Error(`directwork-node did not become ready on ${NODE_BASE}`)
}

async function main() {
  if (NODE_BIN === undefined) {
    throw new Error('no directwork-node binary: run scripts/build-local-node.sh or set DIRECTWORK_NODE_BIN')
  }
  await mkdir(EVIDENCE_DIR, { recursive: true })
  const dataDir = await mkdtemp(join(tmpdir(), 'r07-dw-node-'))
  const evidence = {
    round: 'R07-C',
    startedAt: new Date().toISOString(),
    nodeBin: NODE_BIN,
    nodeBaseUrl: NODE_BASE,
    nodeDataDir: dataDir,
    tasks: []
  }

  const node = spawn(
    NODE_BIN,
    ['-listen', `127.0.0.1:${NODE_PORT}`, '-workers', '1', '-data', dataDir],
    {
      env: {
        ...process.env,
        DIRECTWORK_SUPABASE_EXECUTION_ONLY: '1',
        DIRECTWORK_NODE_ID: 'R07CNODE',
        DIRECTWORK_HARNESS_REGISTRY: REGISTRY
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  const nodeLog = []
  node.stdout.on('data', (chunk) => nodeLog.push(String(chunk)))
  node.stderr.on('data', (chunk) => nodeLog.push(String(chunk)))

  try {
    await waitForNode()
    evidence.nodeStatusBefore = await rawFetch('/v1/node/status').then((res) => res.json)
    const client = new DirectWorkClient({ baseUrl: NODE_BASE })

    // Submit BOTH works up front: the single slot must claim the second one
    // automatically after finishing the first.
    for (const [index, task] of TASKS.entries()) {
      const dir = join(EVIDENCE_DIR, `work-${index + 1}`)
      await mkdir(dir, { recursive: true })
      const taskFile = join(dir, 'task.json')
      const resultFile = join(dir, 'result.json')
      const outFile = join(dir, 'probe-evidence.json')
      const overlayFile = join(dir, 'overlay.yml')

      const payload = {
        schema: 'dsh-directwork.dispatch.v1',
        project_id: 'R07-C',
        round: 'r07',
        task_id: `lastmile-${index + 1}`,
        instruction: task.instruction,
        cwd: dir,
        preset: 'lastmile'
      }
      await writeFile(taskFile, `${JSON.stringify({
        taskId: `r07-task-${index + 1}`,
        dispatchId: task.dispatchId,
        leaseId: `local-lease-${index + 1}`,
        payload
      }, null, 2)}\n`)

      const template = await readFile(join(ROOT, 'probes/dispatch-probe/r07-overlay.example.yml'), 'utf8')
      const overlay = template
        .replaceAll('__ROOT__', ROOT)
        .replaceAll('__TASK_FILE__', taskFile)
        .replaceAll('__RESULT_FILE__', resultFile)
        .replaceAll('__OUT_FILE__', outFile)
      await writeFile(overlayFile, overlay)

      const command = `dsh --profile headless --patch ${overlayFile} dispatch-probe`
      const work = await client.submit({
        dispatchId: task.dispatchId,
        script: command,
        cwd: dir,
        timeoutSec: 300
      })
      evidence.tasks.push({
        dispatchId: task.dispatchId,
        instruction: task.instruction,
        dir,
        taskFile,
        resultFile,
        outFile,
        overlayFile,
        command,
        submitted: work,
        workId: work.work_id
      })
      console.log(`[driver] submitted ${task.dispatchId} -> ${work.work_id} (${work.status})`)
    }

    // Wait for both Works to reach a terminal state.
    for (const entry of evidence.tasks) {
      const started = Date.now()
      let work
      while (Date.now() - started < TASK_TIMEOUT_MS) {
        work = await client.getWork(entry.workId)
        if (['succeeded', 'failed', 'timed_out', 'cancelled'].includes(work.status)) break
        await sleep(500)
      }
      entry.work = work
      entry.events = await client.events(entry.workId)
      entry.stdout = (await rawFetch(`/v1/work/${entry.workId}/stdout`)).text
      entry.stderr = (await rawFetch(`/v1/work/${entry.workId}/stderr`)).text
      entry.probeEvidence = await readFile(entry.outFile, 'utf8').then(JSON.parse).catch(() => null)
      entry.result = await readFile(entry.resultFile, 'utf8').then(JSON.parse).catch(() => null)
      console.log(`[driver] ${entry.dispatchId}: ${work.status} exit=${work.exit_code} slot=${work.slot}`)
    }

    evidence.nodeStatusAfter = await rawFetch('/v1/node/status').then((res) => res.json)
    evidence.workListAfter = await client.listWork({ limit: 10 })
    evidence.secondClaim = await secondClaimEvidence(evidence.tasks)
  } finally {
    evidence.nodeLog = nodeLog.join('').slice(-4000)
    evidence.finishedAt = new Date().toISOString()
    await writeFile(join(EVIDENCE_DIR, 'last-mile.json'), `${JSON.stringify(evidence, null, 2)}\n`)
    node.kill('SIGTERM')
    await new Promise((resolveExit) => node.once('exit', resolveExit))
  }

  console.log(`\n[driver] evidence: ${join(EVIDENCE_DIR, 'last-mile.json')}`)
  for (const entry of evidence.tasks) {
    console.log(
      `[driver] ${entry.dispatchId} work=${entry.workId} slot=${entry.work?.slot} exit=${entry.work?.exit_code} `
      + `session=${entry.probeEvidence?.sessionId ?? '?'} model=${entry.probeEvidence?.selected?.model ?? '?'}`
    )
  }
  console.log(`[driver] second claim: ${JSON.stringify(evidence.secondClaim)}`)
}

function secondClaimEvidence(tasks) {
  const [first, second] = tasks
  if (!first?.work || !second?.work) return { proven: false, reason: 'missing work records' }
  const firstFinished = Date.parse(first.work.finished_at ?? '')
  const secondClaimed = Date.parse(second.work.claimed_at ?? '')
  return {
    proven: Number.isFinite(firstFinished) && Number.isFinite(secondClaimed) && secondClaimed >= firstFinished,
    firstFinishedAt: first.work.finished_at,
    secondClaimedAt: second.work.claimed_at,
    firstSlot: first.work.slot,
    secondSlot: second.work.slot,
    firstWorkId: first.workId,
    secondWorkId: second.workId
  }
}

main().catch((error) => {
  console.error(`[driver] FAILED: ${error?.stack ?? error}`)
  process.exit(1)
})
