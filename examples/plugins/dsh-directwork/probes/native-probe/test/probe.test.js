/**
 * Offline proof of probes/native-probe logic against stub services.
 * No DSH package, no live app, no model: `node --test`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PROBE_SOURCE_KIND,
  PROBE_STRIP_ID,
  PROBE_TOOL_NAME,
  attachProbeStrip,
  clipStripText,
  createProbeTeamTask,
  probeSessionOptions,
  registerProbeTool,
  runProbe,
  spawnProbeSession,
} from '../lib/probe.js'

function makeStubs() {
  const created = []
  const followed = []
  const tools = []
  const tasks = []
  const handlers = new Map()
  const ctx = {
    agents: {
      async create(options) {
        created.push(options)
        return {
          agent: {
            id: options.sessionId,
            followup(message) { followed.push(message) },
            async whenIdle() {},
          },
          dispose: async () => {},
        }
      },
    },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
    agentTeams: {
      async createTask(agent, request) {
        tasks.push({ agent, request })
        return { id: 'task-1', revision: 1, ...request }
      },
    },
    dshGo: {
      handlers,
      strip(id, handler) {
        handlers.set(id, handler)
        return () => handlers.delete(id)
      },
    },
  }
  return { ctx, created, followed, tools, tasks, handlers }
}

const makeUserMessage = input => ({ role: 'user', ...input, id: 'msg-1' })

test('probeSessionOptions pins the model and requires an absolute cwd', () => {
  const options = probeSessionOptions({
    sessionId: 'session-1', cwd: '/root/workspace', provider: 'subq', model: 'subq-savant-1.4-free',
  })
  assert.deepEqual(options.agentOptions, { provider: 'subq', model: 'subq-savant-1.4-free' })
  assert.equal(options.meta.cwd, '/root/workspace')
  assert.throws(
    () => probeSessionOptions({ sessionId: 's', cwd: 'relative/path', provider: 'p', model: 'm' }),
    /absolute path/,
  )
  assert.throws(() => probeSessionOptions({ sessionId: '', cwd: '/x', provider: 'p', model: 'm' }), /sessionId/)
})

test('spawnProbeSession creates a root session with meta.cwd + pinned model and queues a prompt', async () => {
  const { ctx, created, followed } = makeStubs()
  const handle = await spawnProbeSession({ agents: ctx.agents, makeUserMessage }, {
    sessionId: 'session-42', cwd: '/root/workspace/project', provider: 'subq', model: 'subq-savant-1.4-free', prompt: 'do the thing',
  })
  assert.equal(created.length, 1)
  assert.equal(created[0].sessionId, 'session-42')
  assert.deepEqual(created[0].agentOptions, { provider: 'subq', model: 'subq-savant-1.4-free' })
  assert.equal(created[0].meta.cwd, '/root/workspace/project')
  assert.equal(followed.length, 1)
  assert.equal(followed[0].source.kind, PROBE_SOURCE_KIND)
  assert.equal(followed[0].content[0].text, 'do the thing')
  assert.equal(handle.agent.id, 'session-42')
})

test('registerProbeTool registers one named tool and its execute reads status', async () => {
  const { ctx, tools } = makeStubs()
  const status = { teamId: 't', sessionId: 's', provider: 'subq', model: 'm', cwd: '/x', spawn: false }
  registerProbeTool(ctx, { readStatus: () => status })
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, PROBE_TOOL_NAME)
  assert.deepEqual(await tools[0].execute(), status)
  assert.equal(tools[0].output.schema.additionalProperties, false)
})

test('attachProbeStrip emits clipped text and returns the bridge disposer', () => {
  const { ctx, handlers } = makeStubs()
  const dispose = attachProbeStrip(ctx, { readStatus: () => ({ text: 'subq/subq-savant-1.4-free', tone: 'info' }) })
  assert.equal(typeof dispose, 'function')
  const emitted = []
  handlers.get(PROBE_STRIP_ID)({}, value => emitted.push(value))
  assert.equal(emitted.length, 1)
  assert.ok([...emitted[0].text].length <= 24)
  assert.equal(emitted[0].tone, 'info')
  dispose()
  assert.equal(handlers.has(PROBE_STRIP_ID), false)
})

test('clipStripText never exceeds 24 characters', () => {
  for (const text of ['short', 'a'.repeat(24), 'a'.repeat(25), '中'.repeat(40)]) {
    assert.ok([...clipStripText(text)].length <= 24)
  }
})

test('createProbeTeamTask passes the exact live Agent as the caller credential', async () => {
  const { ctx, tasks } = makeStubs()
  const agent = { id: 'root-1' }
  await createProbeTeamTask(ctx, agent, { subject: 's', description: 'd' })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].agent, agent)
  assert.deepEqual(tasks[0].request, { subject: 's', description: 'd' })
})

test('runProbe wires session, team task and strip together', async () => {
  const { ctx, created, tasks, handlers } = makeStubs()
  const result = await runProbe(ctx, {
    makeUserMessage,
    sessionId: 'session-7',
    cwd: '/root/workspace',
    provider: 'subq',
    model: 'subq-savant-1.4-free',
    prompt: 'hello',
  })
  assert.equal(created[0].sessionId, 'session-7')
  assert.equal(tasks.length, 1)
  assert.equal(result.task.id, 'task-1')
  assert.equal(result.emitted.length, 1)
  assert.equal(handlers.size, 0) // disposed
})
