/**
 * TEST DOUBLE: a local fake DirectWork worker server (node:http).
 *
 * It implements the worker-facing subset of the documented DirectWork
 * protocol (docs/baseline/DIRECTWORK-AUDIT.md §2/§4 and B's adapter contract):
 *
 *   POST /v1/dispatch              enqueue a dispatch (idempotent by dispatch_id)
 *   POST /v1/worker/claim          claim the oldest queued task (204 when empty)
 *   POST /v1/worker/renew          renew a lease
 *   POST /v1/worker/progress       append a progress report
 *   POST /v1/worker/complete       terminal success
 *   POST /v1/worker/fail           terminal failure
 *   POST /v1/worker/requeue        put a task back (simulates at-least-once delivery)
 *   GET  /v1/worker/state          inspect tasks/reports/claims (test only)
 *
 * It is NOT the real DirectWork node: no Supabase, no slots, no durable JSON
 * store. It exists to prove the orchestrator loop over a real HTTP boundary.
 */

import http from 'node:http'

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

export async function startFakeDirectWorkServer(options = {}) {
  const redeliverOnce = new Set(options.redeliverDispatches ?? [])
  const state = {
    tasks: [],
    byDispatch: new Map(),
    reports: [],
    claims: [],
    renewals: [],
    errors: [],
    nextTask: 0,
    nextLease: 0
  }

  const send = (response, status, body) => {
    if (body === undefined) {
      response.writeHead(status)
      response.end()
      return
    }
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  const taskView = (task) => ({
    taskId: task.taskId,
    dispatchId: task.dispatchId,
    payload: task.payload,
    leaseId: task.leaseId ?? null,
    status: task.status
  })
  const findTask = (body) => state.tasks.find((task) => task.taskId === body.taskId)

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fake')
    try {
      if (request.method === 'POST' && url.pathname === '/v1/dispatch') {
        const body = await readBody(request)
        if (!body.dispatch_id) return send(response, 400, { error: 'dispatch_id required' })
        const existing = state.byDispatch.get(body.dispatch_id)
        if (existing) return send(response, 202, taskView(existing))
        const task = {
          taskId: `dw-${++state.nextTask}`,
          dispatchId: body.dispatch_id,
          payload: body.payload ?? {},
          status: 'queued',
          leaseId: null,
          result: null,
          error: null,
          redelivered: false
        }
        state.tasks.push(task)
        state.byDispatch.set(task.dispatchId, task)
        return send(response, 202, taskView(task))
      }

      if (request.method === 'POST' && url.pathname === '/v1/worker/claim') {
        await readBody(request)
        const task = state.tasks.find((item) => item.status === 'queued')
        state.claims.push({ seq: state.claims.length + 1, taskId: task?.taskId ?? null })
        if (!task) return send(response, 204)
        task.status = 'claimed'
        task.leaseId = `lease-${++state.nextLease}`
        return send(response, 200, taskView(task))
      }

      if (request.method === 'POST' && url.pathname === '/v1/worker/renew') {
        const body = await readBody(request)
        const task = findTask(body)
        if (!task) return send(response, 404, { error: 'task not found' })
        state.renewals.push({ taskId: task.taskId, leaseId: body.leaseId })
        return send(response, 200, { ok: true })
      }

      if (request.method === 'POST' && url.pathname === '/v1/worker/progress') {
        const body = await readBody(request)
        const task = findTask(body)
        if (!task) return send(response, 404, { error: 'task not found' })
        state.reports.push({
          type: 'progress',
          taskId: task.taskId,
          dispatchId: task.dispatchId,
          phase: body.phase,
          detail: body.detail ?? null
        })
        return send(response, 200, { ok: true })
      }

      if (request.method === 'POST' && url.pathname === '/v1/worker/complete') {
        const body = await readBody(request)
        const task = findTask(body)
        if (!task) return send(response, 404, { error: 'task not found' })
        if (task.status === 'succeeded') return send(response, 409, { error: 'already completed' })
        task.status = 'succeeded'
        task.result = body.result ?? null
        state.reports.push({
          type: 'complete',
          taskId: task.taskId,
          dispatchId: task.dispatchId,
          result: task.result
        })
        if (redeliverOnce.has(task.dispatchId)) {
          redeliverOnce.delete(task.dispatchId)
          task.status = 'queued'
          task.leaseId = null
          task.redelivered = true
        }
        return send(response, 200, { ok: true })
      }

      if (request.method === 'POST' && url.pathname === '/v1/worker/fail') {
        const body = await readBody(request)
        const task = findTask(body)
        if (!task) return send(response, 404, { error: 'task not found' })
        task.status = 'failed'
        task.error = body.error ?? null
        state.reports.push({
          type: 'fail',
          taskId: task.taskId,
          dispatchId: task.dispatchId,
          error: task.error,
          retryable: body.retryable === true
        })
        return send(response, 200, { ok: true })
      }

      if (request.method === 'POST' && url.pathname === '/v1/worker/requeue') {
        const body = await readBody(request)
        const task = findTask(body)
        if (!task) return send(response, 404, { error: 'task not found' })
        task.status = 'queued'
        task.leaseId = null
        return send(response, 200, { ok: true })
      }

      if (request.method === 'GET' && url.pathname === '/v1/worker/state') {
        return send(response, 200, {
          tasks: state.tasks,
          reports: state.reports,
          claims: state.claims,
          renewals: state.renewals
        })
      }

      return send(response, 404, { error: 'not found' })
    } catch (error) {
      state.errors.push(error)
      return send(response, 500, { error: String(error?.message ?? error) })
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  return {
    baseUrl,
    state,
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
    async dispatch(dispatchId, payload) {
      const response = await fetch(`${baseUrl}/v1/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dispatch_id: dispatchId, payload })
      })
      return response.json()
    },
    reportsFor(taskId) {
      return state.reports.filter((report) => report.taskId === taskId)
    },
    async requeue(taskId) {
      await fetch(`${baseUrl}/v1/worker/requeue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId })
      })
    }
  }
}
