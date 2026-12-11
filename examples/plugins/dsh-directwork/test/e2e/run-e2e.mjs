// One-command E2E acceptance for the DirectWork -> DSH Go loop.
//
//   node test/e2e/run-e2e.mjs [--driver fake|local-node|both] [--out FILE]
//
// Per task the harness checks the loop stages:
//   submitted -> claimed -> conversation opened -> free model -> executed ->
//   result reported -> next claimed
// and writes a machine-readable JSON report. Exit code is 0 only when every
// stage of every task passed.

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TASKS } from './fixtures.mjs'
import { runTask } from './worker.mjs'
import { createFakeDriver } from './drivers/fake.mjs'
import { createLocalNodeDriver } from './drivers/local-node.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

const stages = () => ({
  submitted: false,
  claimed: false,
  conversation_opened: false,
  free_model_selected: false,
  executed: false,
  result_reported: false,
  next_claimed: false,
})

async function runFake({ tasks }) {
  const driver = createFakeDriver()
  const taskReports = []
  try {
    await driver.start()
    const workIds = new Map()
    for (const task of tasks) workIds.set(task.id, await driver.submit(task))

    let claimed = null
    for (const [index, task] of tasks.entries()) {
      const report = { taskId: task.id, driver: driver.name, stages: stages() }
      report.workId = workIds.get(task.id)
      report.stages.submitted = true
      claimed = claimed ?? await driver.claim()
      report.stages.claimed = claimed !== null && claimed.task.id === task.id
      if (!report.stages.claimed) throw new Error(`task ${task.id} was not claimed`)
      const result = await runTask(claimed.task)
      report.conversationId = result.conversationId
      report.model = result.model
      report.stages.conversation_opened = typeof result.conversationId === 'string'
      report.stages.free_model_selected = result.freeModel === true
      report.stages.executed = typeof result.output === 'string' && result.output.length > 0
      await driver.complete(claimed.workId, result)
      report.stages.result_reported = driver.result(claimed.workId) !== undefined
      if (index < tasks.length - 1) {
        claimed = await driver.claim()
        report.stages.next_claimed = claimed !== null
      } else {
        report.stages.next_claimed = (await driver.pending()) === 0
      }
      taskReports.push(report)
    }
  } finally {
    await driver.stop()
  }
  return taskReports
}

async function runLocalNode({ tasks }) {
  const driver = createLocalNodeDriver()
  const taskReports = []
  try {
    await driver.start()
    let handle = null
    for (const [index, task] of tasks.entries()) {
      const report = { taskId: task.id, driver: driver.name, stages: stages() }
      handle = handle ?? { ...(await driver.submit(task)) }
      report.workId = handle.workId
      report.stages.submitted = true
      // The node's runtime claims the work (claimed_at / started_at in the record).
      const { work, result } = await driver.wait(handle)
      report.workStatus = work.status
      report.exitCode = work.exit_code
      report.stages.claimed = Boolean(work.claimed_at)
      report.conversationId = result?.conversationId
      report.model = result?.model
      report.stages.conversation_opened = typeof result?.conversationId === 'string'
      report.stages.free_model_selected = result?.freeModel === true
      report.stages.executed = typeof result?.output === 'string' && result.output.length > 0
      report.stages.result_reported = work.status === 'succeeded' && result !== undefined
      if (index < tasks.length - 1) {
        // Submit the next task only after this result is durable, then check the
        // node actually queued it.
        handle = await driver.submit(tasks[index + 1])
        const status = await driver.status()
        report.stages.next_claimed = Number(status.queued ?? 0) + Number(status.busy ?? 0) > 0
      } else {
        handle = null
        report.stages.next_claimed = (await driver.pending()) === 0
      }
      taskReports.push(report)
    }
  } finally {
    await driver.stop()
  }
  return taskReports
}

const driverName = arg('driver', 'both')
const out = arg('out', resolve(HERE, 'reports', `e2e-${driverName}.json`))
const selected = driverName === 'both' ? ['fake', 'local-node'] : [driverName]
const report = { schema: 'dsh-directwork.e2e.v1', driver: driverName, startedAt: new Date().toISOString(), runs: [] }

for (const name of selected) {
  try {
    const taskReports = name === 'fake' ? await runFake({ tasks: TASKS }) : await runLocalNode({ tasks: TASKS })
    report.runs.push({ driver: name, ok: taskReports.every((t) => Object.values(t.stages).every(Boolean)), tasks: taskReports })
  } catch (error) {
    report.runs.push({ driver: name, ok: false, error: String(error?.message ?? error), tasks: [] })
  }
}
report.finishedAt = new Date().toISOString()
report.ok = report.runs.every((run) => run.ok)

await mkdir(dirname(out), { recursive: true })
await writeFile(out, `${JSON.stringify(report, null, 2)}\n`)

for (const run of report.runs) {
  for (const task of run.tasks) {
    const failed = Object.entries(task.stages).filter(([, ok]) => !ok).map(([stage]) => stage)
    console.log(`${run.driver} ${task.taskId}: ${failed.length === 0 ? 'PASS' : `FAIL (${failed.join(', ')})`}`)
  }
  if (run.error !== undefined) console.log(`${run.driver}: FAIL ${run.error}`)
}
console.log(`report: ${out}`)
process.exitCode = report.ok ? 0 : 1
