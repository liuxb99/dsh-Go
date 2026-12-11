/**
 * TEST DOUBLE: HTTP DirectWorkClient for the fake worker server.
 *
 * Implements the DirectWorkClient port from docs/INTEGRATION-CONTRACT.md
 * (claim/renew/progress/complete/fail) over the fake server's worker routes.
 * The real client is B's lib/directwork/client.js; this one exists only so the
 * dispatch loop can be exercised across a real HTTP boundary.
 */

export function createHttpDirectWorkClient({ baseUrl, fetchImpl = fetch }) {
  async function post(path, body) {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {})
    })
    if (response.status === 204) return null
    const text = await response.text()
    const json = text ? JSON.parse(text) : null
    if (!response.ok) {
      throw Object.assign(new Error(json?.error ?? `HTTP ${response.status}`), {
        code: `HTTP_${response.status}`,
        status: response.status
      })
    }
    return json
  }

  return {
    claim: (options) => post('/v1/worker/claim', options),
    renew: (options) => post('/v1/worker/renew', options),
    progress: (options) => post('/v1/worker/progress', options),
    complete: (options) => post('/v1/worker/complete', options),
    fail: (options) => post('/v1/worker/fail', options),
    heartbeat: (options) => post('/v1/worker/heartbeat', options)
  }
}
