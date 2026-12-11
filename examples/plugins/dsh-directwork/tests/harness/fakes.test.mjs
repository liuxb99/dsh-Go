// Behavioural tests for the fake services the integration harness exposes.
// Each scenario-tagged test proves the harness can model that scenario; it is
// NOT Android acceptance.

import test from 'node:test'
import assert from 'node:assert/strict'
import { FakeAgents } from './fakes/agents.mjs'
import { FakeAgentTeams } from './fakes/agent-teams.mjs'
import { FakeLlm } from './fakes/llm.mjs'
import { FakeStorageDomain } from './fakes/storage-domain.mjs'
import { FakeDirectWork } from './fakes/directwork.mjs'

test('[S04] fake agents keeps two conversations isolated and concurrent', async () => {
  const agents = new FakeAgents()
  const first = await agents.create({ sessionId: 'session-a', meta: { cwd: '/tmp/a' } })
  const second = await agents.create({ sessionId: 'session-b', meta: { cwd: '/tmp/b' } })

  await Promise.all([
    first.agent.followup('work A'),
    second.agent.followup('work B'),
    first.agent.whenIdle(),
    second.agent.whenIdle(),
  ])

  assert.equal(agents.list().length, 2)
  assert.deepEqual(first.agent.calls.followup, ['work A'])
  assert.deepEqual(second.agent.calls.followup, ['work B'])
  assert.equal(first.agent.session.id, 'session-a')
  assert.equal(second.agent.session.id, 'session-b')
  await first.dispose()
  assert.equal(agents.list().length, 1)
})

test('[S05] fake DirectWork fails offline and recovers without losing the task', async () => {
  const directwork = new FakeDirectWork()
  const task = directwork.enqueue({ projectId: 'p1', prompt: 'do work' })
  await directwork.register()

  directwork.goOffline()
  await assert.rejects(() => directwork.claim({ projectId: 'p1', agentId: 'a' }), /TRANSPORT/)

  directwork.goOnline()
  const claimed = await directwork.claim({ projectId: 'p1', agentId: 'a' })
  assert.equal(claimed.taskId, task.taskId)
  const duplicate = await directwork.claim({ projectId: 'p1', agentId: 'b' })
  assert.equal(duplicate, null, 'a task must be handed out once')
  await directwork.progress({ taskId: task.taskId, leaseId: claimed.leaseId, phase: 'running' })
  await directwork.complete({ taskId: task.taskId, leaseId: claimed.leaseId, result: { ok: true } })
  assert.equal(directwork.tasks.get(task.taskId).status, 'succeeded')
  assert.equal(directwork.reports.length, 1)
})

test('[S06] storageDomain snapshot survives a simulated restart', async () => {
  const domainSpec = {
    name: 'dsh_directwork',
    version: 1,
    tables: { tasks: {} },
  }
  const before = new FakeStorageDomain()
  const domain = await before.open(domainSpec)
  await domain.table('tasks').put('t1', { status: 'running', round: 2 })
  await domain.table('tasks').update('t1', (task) => ({ ...task, status: 'claimed' }))
  const dump = before.dump()
  await domain.close()

  const after = new FakeStorageDomain({ seed: dump })
  const reopened = await after.open(domainSpec)
  assert.deepEqual(reopened.table('tasks').get('t1'), { status: 'claimed', round: 2 })
  assert.equal(reopened.table('tasks').size, 1)
  await assert.rejects(() => reopened.table('tasks').update('missing', () => null), /missing-key/)
})

test('[S07] fake llm surfaces a quota error and keeps the route pinned', async () => {
  const llm = new FakeLlm().addProvider('free-provider', ['free-model-a', 'free-model-b'])
  assert.deepEqual(llm.listProviders(), ['free-provider'])
  assert.equal((await llm.listModels('free-provider')).length, 2)

  llm.failNext('RATE_LIMIT', { provider: 'free-provider' })
  await assert.rejects(() => llm.listModels('free-provider'), (error) => {
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.retryable, true)
    return true
  })

  const models = await llm.listModels('free-provider')
  assert.equal(models[0].id, 'free-model-a')
  const info = await llm.resolveModelInfo('free-provider', 'free-model-a')
  assert.equal(info.provider, 'free-provider')
  assert.equal(info.id, 'free-model-a')
})

test('fake agentTeams enforces revision CAS on task updates', async () => {
  const teams = new FakeAgentTeams()
  const lead = { id: 'lead-1' }
  const task = await teams.createTask(lead, { subject: 'build harness' })
  assert.equal(task.revision, 1)
  const claimed = await teams.updateTask(lead, {
    task_id: task.id,
    expected_revision: 1,
    action: 'claim',
  })
  assert.equal(claimed.revision, 2)
  assert.equal(claimed.status, 'in_progress')
  await assert.rejects(
    () => teams.updateTask(lead, { task_id: task.id, expected_revision: 1, action: 'complete' }),
    /stale revision/,
  )
  const completed = await teams.updateTask(lead, {
    task_id: task.id,
    expected_revision: 2,
    action: 'complete',
  })
  assert.equal(completed.status, 'completed')
})
