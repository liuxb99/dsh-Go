import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrchestrator, createAgents, baseTask } from './stubs.mjs'

function followupText(agent) {
  const message = agent.followups.at(-1)
  return message.content.map((block) => block.text ?? '').join('')
}

test('checkpointAndContinue persists the handoff, finishes the old session and seeds a new one', async () => {
  const { orchestrator, agents, sessions } = createOrchestrator()
  const task = baseTask({
    checkpoint: {
      summary: 'half done',
      handoff: 'next: write the session tests',
      completed: ['src/session/orchestrator.mjs'],
      nextTasks: ['tests/session'],
      blockers: []
    }
  })

  const first = await orchestrator.ensureConversation(task)
  const continued = await orchestrator.checkpointAndContinue(task, 'context_exhausted')

  assert.notEqual(continued.sessionId, first.sessionId)
  assert.equal(agents.creates.length, 2)

  const checkpoint = sessions.checkpoints.get('task-1')
  assert.equal(checkpoint.reason, 'context_exhausted')
  assert.equal(checkpoint.handoff, 'next: write the session tests')
  assert.deepEqual(checkpoint.nextTasks, ['tests/session'])
  assert.equal(checkpoint.fromSessionId, first.sessionId)

  assert.deepEqual(sessions.finished.map((entry) => entry.sessionId), [first.sessionId])
  assert.ok(sessions.flushed.includes(first.sessionId), 'the old session is flushed')
  assert.equal(first.handle.agent.disposed, true, 'the old handle is disposed')

  const prompt = followupText(continued.agent)
  assert.match(prompt, /Continuation checkpoint/)
  assert.match(prompt, /context_exhausted/)
  assert.match(prompt, /next: write the session tests/)
  assert.match(prompt, /Do not start over/)
})

test('drive detects context exhaustion and continues into a new session', async () => {
  const agents = createAgents({
    onCreate: (agent) => {
      agent.idleOutcome = { status: 'failed', error: { code: 'CONTEXT_LENGTH_EXCEEDED' } }
    }
  })
  const { orchestrator, sessions } = createOrchestrator({ agents })

  const result = await orchestrator.drive(baseTask({ summary: 'partial', handoff: 'continue with tests' }))

  assert.equal(result.status, 'continued')
  assert.equal(result.reason, 'context_exhausted')
  assert.notEqual(result.sessionId, result.previousSessionId)
  assert.equal(agents.creates.length, 2)
  assert.equal(sessions.checkpoints.get('task-1').reason, 'context_exhausted')
  assert.deepEqual(
    orchestrator.reports().map((entry) => entry.phase),
    ['dispatched', 'continued']
  )
})

test('drive classifies a model-quota failure as a continuation too', async () => {
  const agents = createAgents({
    onCreate: (agent) => {
      agent.idleOutcome = { status: 'failed', error: { code: 'RATE_LIMIT' } }
    }
  })
  const { orchestrator } = createOrchestrator({ agents })

  const result = await orchestrator.drive(baseTask())

  assert.equal(result.status, 'continued')
  assert.equal(result.reason, 'model_quota')
  assert.equal(agents.creates.length, 2)
})

test('drive reports a normal successful outcome without a continuation', async () => {
  const { orchestrator, agents } = createOrchestrator()

  const result = await orchestrator.drive(baseTask())

  assert.equal(result.status, 'succeeded')
  assert.equal(agents.creates.length, 1)
  assert.deepEqual(
    orchestrator.reports().map((entry) => entry.phase),
    ['dispatched', 'succeeded']
  )
})

test('drive resumes an idle failed session instead of creating a second one', async () => {
  const agents = createAgents({
    onCreate: (agent) => {
      agent.idleOutcome = { status: 'interrupted', error: { code: 'SERVER' } }
    }
  })
  const { orchestrator } = createOrchestrator({ agents })

  const first = await orchestrator.drive(baseTask())
  assert.equal(first.status, 'interrupted')

  const second = await orchestrator.drive(baseTask())
  assert.equal(second.status, 'interrupted')
  assert.equal(agents.creates.length, 1, 'the same session is reused after an interrupted turn')
})
