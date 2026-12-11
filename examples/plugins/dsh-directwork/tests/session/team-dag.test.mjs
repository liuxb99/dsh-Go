import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrchestrator, createAgentTeams, createAgent } from './stubs.mjs'

const roles = [
  { name: 'planner', description: 'plan the round', prompt: 'Plan the work.' },
  { name: 'implementer', description: 'write the code', prompt: 'Implement the plan.' }
]

const tasks = [
  // Deliberately out of dependency order: the orchestrator must topologically order.
  {
    id: 'implement',
    subject: 'Implement',
    description: 'Implement the plan',
    blocked_by: ['plan'],
    write_scopes: ['src/']
  },
  { id: 'plan', subject: 'Plan', description: 'Write the plan' }
]

test('startTeam spawns the roles and creates a blocked_by DAG', async () => {
  const agentTeams = createAgentTeams()
  const { orchestrator } = createOrchestrator({ agentTeams })
  const lead = createAgent('lead-session')

  const result = await orchestrator.startTeam(lead, { roles, tasks })

  assert.equal(agentTeams.spawnCalls.length, 2)
  assert.deepEqual(agentTeams.spawnCalls.map((call) => call.name), ['planner', 'implementer'])
  assert.deepEqual(agentTeams.spawnCalls[0].prompt, [{ type: 'text', text: 'Plan the work.' }])
  assert.equal(agentTeams.spawnCalls[0].context, 'fresh')

  assert.deepEqual(agentTeams.createTaskCalls.map((call) => call.subject), ['Plan', 'Implement'])
  assert.equal(agentTeams.createTaskCalls[0].blockedBy, undefined)
  assert.deepEqual(agentTeams.createTaskCalls[1].blockedBy, ['task-1'])
  assert.deepEqual(agentTeams.createTaskCalls[1].writeScopes, ['src/'])

  assert.deepEqual(result.taskIds, { plan: 'task-1', implement: 'task-2' })
  assert.deepEqual(result.created, ['plan', 'implement'])
})

test('startTeam is idempotent by teammate name and task id', async () => {
  const agentTeams = createAgentTeams()
  const { orchestrator } = createOrchestrator({ agentTeams })
  const lead = createAgent('lead-session')

  await orchestrator.startTeam(lead, { roles, tasks })
  const second = await orchestrator.startTeam(lead, { roles, tasks })

  assert.equal(agentTeams.spawnCalls.length, 2, 'no teammate is spawned twice')
  assert.equal(agentTeams.tasks.length, 2, 'no team task is created twice')
  assert.deepEqual(second.reused, ['plan', 'implement'])
  assert.deepEqual(second.created, [])
  assert.deepEqual(second.taskIds, { plan: 'task-1', implement: 'task-2' })
})

test('a cyclic team DAG is rejected before creating anything', async () => {
  const agentTeams = createAgentTeams()
  const { orchestrator } = createOrchestrator({ agentTeams })
  const lead = createAgent('lead-session')

  await assert.rejects(
    orchestrator.startTeam(lead, {
      roles,
      tasks: [
        { id: 'a', subject: 'A', blocked_by: ['b'] },
        { id: 'b', subject: 'B', blocked_by: ['a'] }
      ]
    }),
    { name: 'TeamDagError', code: 'TEAM_DAG_CYCLE' }
  )
  assert.equal(agentTeams.spawnCalls.length, 0)
  assert.equal(agentTeams.tasks.length, 0)
})

test('a missing dependency is rejected', async () => {
  const agentTeams = createAgentTeams()
  const { orchestrator } = createOrchestrator({ agentTeams })
  const lead = createAgent('lead-session')

  await assert.rejects(
    orchestrator.startTeam(lead, {
      roles,
      tasks: [{ id: 'a', subject: 'A', blocked_by: ['does-not-exist'] }]
    }),
    { name: 'TeamDagError', code: 'TEAM_DAG_MISSING' }
  )
})
