// One DSH Go work step executed by the local DirectWork node.
//
// The node runs this as the work command; it never decides which task to run.
// Reading the task file, opening the conversation, selecting the free model and
// writing the result are all done here, so the same worker logic is used by the
// fake and local-node drivers.
//
//   node worker-cli.mjs --task-file <json> [--result-file <json>]

import { readFile, writeFile } from 'node:fs/promises'
import { runTask } from './worker.mjs'

const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const taskFile = arg('task-file')
if (taskFile === undefined) {
  console.error('worker-cli: --task-file is required')
  process.exit(2)
}

const task = JSON.parse(await readFile(taskFile, 'utf8'))
const result = await runTask(task, { cwd: task.cwd })

const resultFile = arg('result-file')
if (resultFile !== undefined) await writeFile(resultFile, `${JSON.stringify(result, null, 2)}\n`)
console.log(JSON.stringify(result))
