// Fake DirectWork node for integration tests.
//
// Implements the documented local-node surface used by the plugin's future
// worker path (B's audit: docs/research/B-r01-directwork-protocol.md §7.1,
// §1.5, §2.1). It is intentionally small:
//
//   GET  /v1/node/status
//   GET  /v1/work?limit=
//   POST /v1/work                 (202 / 409 dispatch conflict)
//   GET  /v1/work/{id}
//   GET  /v1/work/{id}/events
//   POST /v1/work/{id}/cancel
//
// TODO(B/F): add the worker-protocol routes (`POST /v1/script`,
// `GET /v1/script/{request_id}`, `/log`) once lib/directwork/client.js lands.
// There is no HTTP claim/lease route: the local queue claims in-process and
// Supabase claims through an RPC (B audit §2.2-2.4).

import { createServer } from 'node:http'

const json = (res, status, body) => {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  req.on('error', reject)
})

export function createFakeDirectWork() {
  const works = new Map()
  const byDispatch = new Map()
  const events = new Map()
  let seq = 0
  const now = () => new Date().toISOString()

  const workView = (work) => ({
    id: work.id,
    dispatch_id: work.dispatch_id,
    status: work.status,
    created_at: work.created_at,
    updated_at: work.updated_at,
    request: work.request,
  })

  const addEvent = (work, type, detail = {}) => {
    const list = events.get(work.id) ?? []
    list.push({ id: `${work.id}-e${list.length + 1}`, work_id: work.id, type, at: now(), ...detail })
    events.set(work.id, list)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake')
    const path = url.pathname
    try {
      if (req.method === 'GET' && path === '/v1/node/status') {
        const pending = [...works.values()].filter((w) => w.status === 'pending').length
        const running = [...works.values()].filter((w) => w.status === 'running').length
        return json(res, 200, {
          online: true,
          machine: 'fake-node',
          max_workers: 1,
          busy_workers: running,
          queued_works: pending,
          works: works.size,
        })
      }

      if (req.method === 'GET' && path === '/v1/work') {
        const limit = Number(url.searchParams.get('limit') ?? 50)
        const list = [...works.values()].slice(-limit).map(workView)
        return json(res, 200, { works: list })
      }

      if (req.method === 'POST' && path === '/v1/work') {
        const raw = await readBody(req)
        let request
        try { request = JSON.parse(raw) } catch { return json(res, 400, { error: 'invalid json' }) }
        if (typeof request?.dispatch_id === 'string' && request.dispatch_id !== '') {
          const existing = byDispatch.get(request.dispatch_id)
          if (existing !== undefined) {
            const same = JSON.stringify(existing.request) === JSON.stringify(request)
            return same
              ? json(res, 202, workView(existing))
              : json(res, 409, { error: 'dispatch conflict', dispatch_id: request.dispatch_id })
          }
        }
        seq += 1
        const work = {
          id: `work-${seq}`,
          dispatch_id: typeof request?.dispatch_id === 'string' ? request.dispatch_id : null,
          status: 'pending',
          created_at: now(),
          updated_at: now(),
          request,
        }
        works.set(work.id, work)
        if (work.dispatch_id !== null) byDispatch.set(work.dispatch_id, work)
        addEvent(work, 'submitted')
        return json(res, 202, workView(work))
      }

      const match = path.match(/^\/v1\/work\/([^/]+)(?:\/(events|cancel))?$/)
      if (match) {
        const work = works.get(match[1])
        if (work === undefined) return json(res, 404, { error: 'not found' })
        const sub = match[2]
        if (req.method === 'GET' && sub === undefined) return json(res, 200, workView(work))
        if (req.method === 'GET' && sub === 'events') return json(res, 200, { events: events.get(work.id) ?? [] })
        if (req.method === 'POST' && sub === 'cancel') {
          if (['succeeded', 'failed', 'cancelled', 'timed_out'].includes(work.status)) {
            return json(res, 400, { ok: false, error: `cannot cancel ${work.status}` })
          }
          work.status = 'cancelled'
          work.updated_at = now()
          addEvent(work, 'cancelled')
          return json(res, 200, { ok: true })
        }
      }

      return json(res, 404, { error: `no route ${req.method} ${path}` })
    } catch (error) {
      return json(res, 500, { error: String(error?.message ?? error) })
    }
  })

  return {
    server,
    works,
    events,
    /** Start on an ephemeral port; resolves to the base URL. */
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const { port } = server.address()
      return `http://127.0.0.1:${port}`
    },
    /** Test-only state driver (the documented API has no caller-set status). */
    transition(id, status) {
      const work = works.get(id)
      if (work === undefined) throw new Error(`unknown work ${id}`)
      work.status = status
      work.updated_at = now()
      addEvent(work, status)
    },
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
