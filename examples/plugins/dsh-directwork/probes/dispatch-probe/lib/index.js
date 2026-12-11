/**
 * Dispatch probe: the last-mile bridge inside the real DSH engine.
 *
 * It is loaded through a profile patch overlay (like A's session probe) and
 * runs one DirectWork dispatch through C's dispatch queue loop:
 *
 *   task file -> createDispatchQueue (optional durable dedup store)
 *     -> claim (the one task handed to this process)
 *     -> createDispatchOrchestrator
 *          -> free model (allowlist only)
 *          -> A's lib/native/session.js openWorkSession() in the real engine
 *          -> followup(natural-language instruction) -> driveToIdle()
 *          -> progress lines on stdout, terminal result in the result file
 *
 * The DirectWork work command that hosts this process is the report channel:
 * the node records this process's stdout and exit code as the Work result.
 * That is why the injected `client` writes progress to stdout and the terminal
 * state to a result file instead of speaking HTTP - the node owns the Work row.
 *
 * Optional config:
 *   dedupStoreFile    JSON file used as a durable Store for dispatch dedup,
 *                     shared by several probe processes (cross-process dedup)
 *   sleepBeforeDriveMs  delay between opening the session and driving it, so a
 *                     test can interrupt the process mid-run
 *   resumeSessionId   forwarded as the task's resume_session_id
 *
 * Real here: DSH Context/services, agent creation, preset mount, model pin,
 * turn execution, A's session module, C's dispatch queue/orchestrator.
 * Stand-in: B's DirectWorkClient is not used inside the engine (no Work write
 * API exists on the local node); the driver outside uses the real client.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'

import { bindNativeSession, driveToIdle, openWorkSession } from '../../../lib/native/session.js'
import { createDispatchOrchestrator } from '../../../src/dispatch/orchestrator.mjs'
import { createDispatchQueue } from '../../../src/dispatch/queue.mjs'

export const name = 'dsh-directwork-dispatch-probe'
export const inject = ['agents', 'sessions', 'llm', 'agentPresets']

function writeJson(path, value) {
  if (path === undefined) return
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, path)
}

/** Minimal durable Store (lib/store.js shape) over one JSON file. */
function createFileStore(path) {
  const read = () => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return {}
    }
  }
  const write = (data) => {
    const tmp = `${path}.tmp`
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`)
    renameSync(tmp, path)
  }
  return {
    async get(key) {
      return read()[key]
    },
    async set(key, value) {
      const data = read()
      data[key] = value
      write(data)
    },
    async update(key, fn) {
      const data = read()
      data[key] = fn(data[key])
      write(data)
      return data[key]
    },
    async list(prefix = '') {
      return Object.keys(read()).filter((key) => key.startsWith(prefix))
    }
  }
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

export function apply(ctx, config = {}) {
  bindNativeSession(ctx)
  if (config.run !== true) return

  ctx.effect(() => {
    const startedAt = Date.now()
    const evidence = {
      probe: 'r07-c-last-mile',
      startedAt: new Date(startedAt).toISOString(),
      taskFile: config.taskFile,
      resultFile: config.resultFile,
      out: config.out,
      dedupStoreFile: config.dedupStoreFile ?? null,
      pid: process.pid
    }

    const run = async () => {
      const task = JSON.parse(readFileSync(config.taskFile, 'utf8'))
      if (config.resumeSessionId !== undefined) {
        task.payload = { ...(task.payload ?? {}), resume_session_id: config.resumeSessionId }
      }
      evidence.taskId = task.taskId
      evidence.dispatchId = task.dispatchId
      evidence.leaseId = task.leaseId ?? null
      evidence.instruction = task.payload?.instruction ?? null
      evidence.resumeSessionId = task.payload?.resume_session_id ?? null

      const progress = []
      const client = {
        async claim() {
          return null // replaced below by the one-shot claim source
        },
        async renew() {
          return { ok: true }
        },
        async progress({ phase, detail }) {
          const entry = { phase, detail: detail ?? null, at: new Date().toISOString() }
          progress.push(entry)
          console.log(`[dispatch-progress] ${phase} ${JSON.stringify(entry.detail)}`)
        },
        async complete({ result }) {
          writeJson(config.resultFile, { terminal: 'succeeded', result })
          console.log('[dispatch-terminal] succeeded')
        },
        async fail({ error, retryable }) {
          writeJson(config.resultFile, { terminal: 'failed', error, retryable })
          console.log(`[dispatch-terminal] failed retryable=${retryable} ${JSON.stringify(error)}`)
        }
      }
      // The node already claimed the Work: this process has exactly one task.
      let handedOut = false
      client.claim = async () => {
        if (handedOut) return null
        handedOut = true
        return task
      }

      const sessionFactory = {
        async openWorkSession(options) {
          const handle = await openWorkSession({ ...options, ctx })
          evidence.sessionId = handle.sessionId
          evidence.selected = handle.agent.model.current?.() ?? null
          evidence.composedPreset = ctx.agentPresets.composedPreset?.(handle.agent.ctx) ?? null
          // Partial evidence before the turn: an interrupted run is still diagnosable.
          writeJson(config.out, { ...evidence, partial: true, progress })
          return handle
        },
        async driveToIdle(agent, options) {
          if (config.sleepBeforeDriveMs > 0) await sleep(config.sleepBeforeDriveMs)
          const result = await driveToIdle(agent, { ...options, ctx })
          evidence.drive = {
            status: result.status,
            reason: result.reason,
            lastMessage: result.lastMessage,
            messageCount: result.messageCount,
            messages: result.messages,
            elapsedMs: result.elapsedMs
          }
          return result
        }
      }

      const queue = createDispatchQueue({
        concurrency: 1,
        ...(config.dedupStoreFile === undefined ? {} : { store: createFileStore(config.dedupStoreFile) })
      })

      const orchestrator = createDispatchOrchestrator({
        client,
        sessionFactory,
        queue,
        modelPolicy: { allow: [config.model] },
        concurrency: 1,
        stopWhenEmpty: true,
        idleDelayMs: 5,
        log: {
          info() {},
          debug() {},
          warn: (...args) => console.log('[dispatch-warn]', ...args.map(String)),
          error: (...args) => console.error('[dispatch-error]', ...args.map(String))
        }
      })

      const loop = await orchestrator.run({ maxTasks: 1 })
      evidence.stats = loop.stats
      evidence.outcomes = loop.outcomes
      evidence.progress = progress
      evidence.records = orchestrator.records()
      evidence.finishedAt = new Date().toISOString()
      evidence.totalElapsedMs = Date.now() - startedAt
      writeJson(config.out, evidence)
      const failed = (loop.stats?.failed ?? 0) > 0
      console.log(`[dispatch-probe] ${failed ? 'failed' : 'ok'} session=${evidence.sessionId ?? '(duplicate, no session)'} model=${evidence.selected?.provider ?? ''}/${evidence.selected?.model ?? ''} duplicates=${loop.stats?.duplicates ?? 0}`)
      process.exit(failed ? 1 : 0)
    }

    run().catch((error) => {
      evidence.status = 'error'
      evidence.error = String(error?.stack ?? error)
      evidence.finishedAt = new Date().toISOString()
      evidence.totalElapsedMs = Date.now() - startedAt
      writeJson(config.out, evidence)
      console.error(`[dispatch-probe] error: ${error?.stack ?? error}`)
      process.exit(2)
    })

    return () => {}
  }, 'dispatch-probe: run once')
}
