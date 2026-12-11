// Local DirectWork node driver for the E2E harness.
//
// Starts the real Go `directwork-node` (built from the DirectWork checkout in
// execution-only mode: no Supabase credential, no production write) on a
// loopback port with a throwaway data directory, submits durable work through
// the documented `POST /v1/work`, and lets the node's own runtime execute the
// DSH Go worker command. The result is read back from the work record and the
// worker's result file, so the loop really crosses the node's queue, slots,
// process execution and durable status.
//
// The binary is not built here: pass --node-bin, set DIRECTWORK_NODE_BIN, or run
// scripts/build-local-node.sh first.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER_CLI = resolve(HERE, '..', 'worker-cli.mjs')

const freePort = () => new Promise((resolvePort, rejectPort) => {
  const server = createServer()
  server.once('error', rejectPort)
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => resolvePort(port))
  })
})

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

export function resolveNodeBin(explicit) {
  const candidates = [explicit, process.env.DIRECTWORK_NODE_BIN, '/tmp/directwork-node']
  return candidates.find((candidate) => typeof candidate === 'string' && candidate !== '' && existsSync(candidate))
}

export function resolveRegistry() {
  const candidates = [process.env.DIRECTWORK_HARNESS_REGISTRY, '/root/workspace/DirectWork/configs/harness-unified-registry.json']
  return candidates.find((candidate) => typeof candidate === 'string' && candidate !== '' && existsSync(candidate))
}

export function createLocalNodeDriver({ nodeBin, registry, timeoutMs = 120_000 } = {}) {
  const bin = resolveNodeBin(nodeBin)
  if (bin === undefined) {
    throw new Error(
      'no directwork-node binary: run scripts/build-local-node.sh, or pass --node-bin / set DIRECTWORK_NODE_BIN',
    )
  }
  const registryPath = registry ?? resolveRegistry()
  const children = new Set()
  let child
  let baseUrl
  let dataDir

  const http = async (method, path, body) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, json: await response.json().catch(() => undefined) }
  }

  return {
    name: 'local-node',
    async start() {
      dataDir = await mkdtemp(join(tmpdir(), 'dsh-directwork-e2e-'))
      const port = await freePort()
      baseUrl = `http://127.0.0.1:${port}`
      const env = {
        ...process.env,
        DIRECTWORK_SUPABASE_EXECUTION_ONLY: '1',
        DIRECTWORK_NODE_ID: 'E2ENODE',
        ...(registryPath === undefined ? {} : { DIRECTWORK_HARNESS_REGISTRY: registryPath }),
      }
      child = spawn(bin, ['-listen', `127.0.0.1:${port}`, '-workers', '2', '-data', dataDir], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.add(child)
      child.stdout.on('data', () => {})
      child.stderr.on('data', () => {})
      for (let i = 0; i < 100; i += 1) {
        try {
          const { status } = await http('GET', '/v1/node/status')
          if (status === 200) return baseUrl
        } catch {
          // not listening yet
        }
        await sleep(100)
      }
      throw new Error(`directwork-node did not become ready on ${baseUrl}`)
    },
    async submit(task) {
      const taskFile = join(dataDir, `${task.id}.task.json`)
      const resultFile = join(dataDir, `${task.id}.result.json`)
      const payload = { ...task, cwd: dataDir }
      await writeFile(taskFile, `${JSON.stringify(payload)}\n`)
      const command = `node ${WORKER_CLI} --task-file ${taskFile} --result-file ${resultFile}`
      const { status, json } = await http('POST', '/v1/work', {
        dispatch_id: task.dispatchId,
        case_id: task.id,
        project: task.projectId,
        machine: process.env.HOSTNAME ?? 'localhost',
        command,
        cwd: dataDir,
        workspace_root: dataDir,
        timeout_sec: 120,
        task,
      })
      if (status !== 202) throw new Error(`local-node submit failed: ${status} ${JSON.stringify(json)}`)
      return { workId: json.work_id, resultFile }
    },
    /** Wait for the node's runtime to finish the work, then read the result. */
    async wait(handle, { timeoutMs: limitMs = timeoutMs } = {}) {
      const started = Date.now()
      let work
      while (Date.now() - started < limitMs) {
        const { status, json } = await http('GET', `/v1/work/${handle.workId}`)
        if (status === 200 && ['succeeded', 'failed', 'timed_out', 'cancelled'].includes(json.status)) {
          work = json
          break
        }
        await sleep(100)
      }
      if (work === undefined) throw new Error(`work ${handle.workId} did not finish within ${limitMs} ms`)
      const stdout = (await http('GET', `/v1/work/${handle.workId}/stdout`)).json
      let result
      try {
        result = JSON.parse(await readFile(handle.resultFile, 'utf8'))
      } catch {
        result = undefined
      }
      return { work, result, stdout }
    },
    async status() {
      const { json } = await http('GET', '/v1/node/status')
      return json ?? {}
    },
    async pending() {
      const status = await this.status()
      return Number(status.queued ?? 0)
    },
    async stop() {
      for (const running of children) running.kill('SIGTERM')
      children.clear()
      child = undefined
    },
  }
}
