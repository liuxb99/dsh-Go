import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertFreeSelection,
  createSessionOrchestrator,
  FreeModelUnavailable,
  resolveFreeModel
} from '../../src/session/orchestrator.mjs'
import { createDefaultModel, createLlm, createOrchestrator, baseTask } from './stubs.mjs'

const catalog = createLlm({
  providers: {
    'free-provider': ['free-model', 'preferred-free'],
    'other-provider': ['other-free']
  }
})

test('only an allowlisted model is returned', async () => {
  const selection = await resolveFreeModel({ allow: ['free-provider/free-model'] }, catalog)
  assert.deepEqual(selection, { provider: 'free-provider', model: 'free-model' })
})

test('prefer reorders within the allowlist but never widens it', async () => {
  const selection = await resolveFreeModel(
    { allow: ['free-provider/free-model', 'free-provider/preferred-free'], prefer: ['free-provider/preferred-free'] },
    catalog
  )
  assert.deepEqual(selection, { provider: 'free-provider', model: 'preferred-free' })
})

test('an empty allowlist throws instead of using the default model', async () => {
  const defaultModel = createDefaultModel()
  const orchestrator = createSessionOrchestrator({
    agents: {},
    agentPresets: {},
    llm: catalog,
    agentDefaultModel: defaultModel,
    agentTeams: {},
    sessions: {},
    newSessionId: () => 'session-1'
  })

  await assert.rejects(orchestrator.resolveFreeModel({ allow: [] }), FreeModelUnavailable)
  assert.equal(defaultModel.calls.length, 0, 'the default model must never be consulted')
})

test('an allowlisted model missing from the catalog is skipped, not forced', async () => {
  await assert.rejects(
    resolveFreeModel({ allow: ['free-provider/missing-model'] }, catalog),
    FreeModelUnavailable
  )
})

test('a model rejected by the deployment free check is not selected', async () => {
  const paidOnly = createLlm({ providers: { 'free-provider': ['free-model'] }, isFree: async () => false })
  await assert.rejects(resolveFreeModel({ allow: ['free-provider/free-model'] }, paidOnly), FreeModelUnavailable)
})

test('a bare model id without a catalog cannot be pinned and throws', async () => {
  await assert.rejects(resolveFreeModel({ allow: ['free-model'] }, createLlm()), FreeModelUnavailable)
})

test('a bare model id is pinned to the catalog provider', async () => {
  const selection = await resolveFreeModel({ allow: ['free-model'] }, catalog)
  assert.deepEqual(selection, { provider: 'free-provider', model: 'free-model' })
})

test('assertFreeSelection rejects a model outside the allowlist', () => {
  assert.throws(
    () => assertFreeSelection({ provider: 'paid-provider', model: 'paid-model' }, { allow: ['free-provider/free-model'] }),
    FreeModelUnavailable
  )
  assert.deepEqual(
    assertFreeSelection({ provider: 'free-provider', model: 'free-model' }, { allow: ['free-provider/free-model'] }),
    { provider: 'free-provider', model: 'free-model' }
  )
})

test('ensureConversation never falls back to the default paid model', async () => {
  const defaultModel = createDefaultModel()
  const { orchestrator, agents } = createOrchestrator({
    llm: createLlm({ providers: { 'paid-provider': ['paid-model'] } }),
    agentDefaultModel: defaultModel
  })

  await assert.rejects(
    orchestrator.ensureConversation(baseTask({ modelPolicy: { allow: ['free-provider/free-model'] } })),
    FreeModelUnavailable
  )
  assert.equal(agents.creates.length, 0)
  assert.equal(defaultModel.calls.length, 0)
})
