import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrchestrator, createAgents, createSessions, baseTask } from './stubs.mjs'

test('after a restart the persisted active session is resumed, never duplicated', async () => {
  const sessions = createSessions()
  const beforeRestart = createOrchestrator({ sessions, agents: createAgents() })
  const first = await beforeRestart.orchestrator.ensureConversation(baseTask())
  assert.equal(beforeRestart.agents.creates.length, 1)

  // Restart: new process, same durable session records, no live Agent handles.
  const afterRestart = createOrchestrator({ sessions, agents: createAgents() })
  const resumed = await afterRestart.orchestrator.ensureConversation(baseTask())

  assert.equal(resumed.reused, true)
  assert.equal(resumed.sessionId, first.sessionId)
  assert.equal(afterRestart.agents.creates.length, 0, 'no second session is created')
  assert.equal(afterRestart.agents.resumeCalls.length, 1)
  assert.equal(afterRestart.agents.resumeCalls[0].resumeSessionId, first.sessionId)
})

test('a checkpoint persisted before the restart resumes the continuation session', async () => {
  const sessions = createSessions()
  const before = createOrchestrator({ sessions, agents: createAgents() })
  const task = baseTask({ checkpoint: { summary: 'first half', handoff: 'do the second half' } })
  await before.orchestrator.ensureConversation(task)
  const continued = await before.orchestrator.checkpointAndContinue(task, 'context_exhausted')

  const after = createOrchestrator({ sessions, agents: createAgents() })
  const resumed = await after.orchestrator.ensureConversation(task)

  assert.equal(resumed.sessionId, continued.sessionId)
  assert.equal(after.agents.creates.length, 0)
  assert.equal(sessions.checkpoints.get('task-1').handoff, 'do the second half')
})

test('a running task without a resumable Agent fails instead of duplicating the session', async () => {
  const sessions = createSessions()
  await sessions.save({ sessionId: 'orphan-session', taskId: 'task-1', owner: 'orchestrator', state: 'running' })
  const agents = createAgents({ resumeCreates: false })
  const { orchestrator } = createOrchestrator({ sessions, agents })

  await assert.rejects(orchestrator.ensureConversation(baseTask()), {
    name: 'SessionResumeUnavailable',
    code: 'SESSION_RESUME_UNAVAILABLE'
  })
  assert.equal(agents.creates.length, 0)
})
