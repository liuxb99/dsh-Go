// Fake DirectWork driver for the E2E harness.
//
// Reuses the integration fake node (documented /v1/work surface) and adds the
// worker-side claim/complete bookkeeping in this process: the real node has no
// HTTP claim route (the queue claims in-process, Supabase claims through an
// RPC), so a fake driver models that step explicitly instead of inventing an
// API on the real node.

import { createFakeDirectWork } from '../../integration/fake-directwork.mjs'

export function createFakeDriver() {
  const fake = createFakeDirectWork()
  const results = new Map()
  let baseUrl

  const http = async (method, path, body) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, json: await response.json().catch(() => undefined) }
  }

  return {
    name: 'fake',
    async start() {
      baseUrl = await fake.start()
      return baseUrl
    },
    async submit(task) {
      const { status, json } = await http('POST', '/v1/work', {
        dispatch_id: task.dispatchId,
        case_id: task.id,
        project: task.projectId,
        machine: 'fake-node',
        command: `dsh-go: ${task.prompt}`,
        cwd: process.cwd(),
        workspace_root: process.cwd(),
        timeout_sec: 60,
        task,
      })
      if (status !== 202) throw new Error(`fake submit failed: ${status} ${JSON.stringify(json)}`)
      return json.id
    },
    /** Claim the oldest pending work, like the node's in-process queue. */
    async claim() {
      const pending = [...fake.works.values()].find((work) => work.status === 'pending')
      if (pending === undefined) return null
      fake.transition(pending.id, 'claimed')
      return { workId: pending.id, task: pending.request.task }
    },
    async complete(workId, result) {
      results.set(workId, result)
      fake.transition(workId, 'succeeded')
    },
    result(workId) {
      return results.get(workId)
    },
    async pending() {
      return [...fake.works.values()].filter((work) => work.status === 'pending').length
    },
    async stop() {
      await fake.close()
    },
  }
}
