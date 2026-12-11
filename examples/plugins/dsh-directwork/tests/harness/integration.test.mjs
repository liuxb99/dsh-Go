// Integration-level harness tests: plugin + all fake services in one context.

import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../../src/index.mjs'
import { createHarness, ALL_SERVICES } from './create-harness.mjs'

test('[S08] harness opens a project session with cwd, preset and pinned model', async () => {
  const { fakes } = createHarness()
  const handle = await fakes.agents.create({
    sessionId: 'project-session-1',
    agentOptions: { provider: 'free-provider', model: 'free-model-a' },
    meta: { cwd: '/root/workspace/remote-project', agentPreset: 'dsh-directwork' },
  })

  const recorded = fakes.agents.createCalls.at(-1)
  assert.equal(recorded.meta.cwd, '/root/workspace/remote-project')
  assert.equal(recorded.meta.agentPreset, 'dsh-directwork')
  assert.deepEqual(recorded.agentOptions, { provider: 'free-provider', model: 'free-model-a' })

  handle.agent.model.select({ provider: 'free-provider', model: 'free-model-b' })
  assert.deepEqual(handle.agent.model.current(), { provider: 'free-provider', model: 'free-model-b' })

  await handle.agent.followup({ role: 'user', content: 'work on the remote project' })
  await handle.agent.whenIdle()
  assert.equal(handle.agent.calls.followup.length, 1)
  await handle.dispose()
})

test('harness wires every documented fake service into one context', () => {
  const { ctx, services, injections } = createHarness()
  assert.deepEqual([...services.keys()].sort(), [...ALL_SERVICES].sort())
  apply(ctx)
  assert.equal(injections.length, 1)
  assert.deepEqual(injections[0].deps, ['dshGo'])
  assert.equal(injections[0].ran, true)
  assert.ok(ctx.get('agents'))
  assert.ok(ctx.get('agentTeams'))
  assert.ok(ctx.get('llm'))
  assert.ok(ctx.get('storageDomain'))
  assert.ok(ctx.get('dshGo'))
})
