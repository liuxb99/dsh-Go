import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrchestrator, createAgents, createLlm, baseTask } from './stubs.mjs'

test('concurrent ensureConversation calls create exactly one session', async () => {
  const agents = createAgents()
  const create = agents.create.bind(agents)
  agents.create = async (options) => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    return create(options)
  }
  const { orchestrator } = createOrchestrator({ agents })

  const [first, second] = await Promise.all([
    orchestrator.ensureConversation(baseTask()),
    orchestrator.ensureConversation(baseTask())
  ])

  assert.equal(agents.creates.length, 1)
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(first.reused, false)
  assert.equal(second.reused, true)
})

test('creation pins the free model, cwd and preset, and mounts the preset', async () => {
  const { orchestrator, agents, agentPresets } = createOrchestrator({
    llm: createLlm({ providers: { 'free-provider': ['free-model'] } })
  })

  await orchestrator.ensureConversation(baseTask())

  assert.equal(agents.creates.length, 1)
  const options = agents.creates[0]
  assert.deepEqual(options.agentOptions, { provider: 'free-provider', model: 'free-model' })
  assert.deepEqual(options.meta, { cwd: '/root/workspace/project', agentPreset: 'directwork' })
  assert.equal(typeof options.setup, 'function')
  assert.equal(agentPresets.mounts.length, 1)
  assert.equal(agentPresets.mounts[0].presetId, 'directwork')
})

test('a second call reuses the active session instead of creating another', async () => {
  const { orchestrator, agents } = createOrchestrator()

  const first = await orchestrator.ensureConversation(baseTask())
  const second = await orchestrator.ensureConversation(baseTask())

  assert.equal(agents.creates.length, 1)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(second.reused, true)
})

test('no session is created when no free model can be resolved', async () => {
  const { orchestrator, agents } = createOrchestrator({ llm: createLlm({ providers: {} }) })

  await assert.rejects(
    orchestrator.ensureConversation(baseTask({ modelPolicy: { allow: [] } })),
    { name: 'FreeModelUnavailable', code: 'FREE_MODEL_UNAVAILABLE' }
  )
  assert.equal(agents.creates.length, 0)
})
