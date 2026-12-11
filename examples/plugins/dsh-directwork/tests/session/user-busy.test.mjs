import test from 'node:test'
import assert from 'node:assert/strict'
import { createOrchestrator, createSessions, baseTask } from './stubs.mjs'

async function userOwnedSession(reason = 'user is typing in this conversation') {
  const sessions = createSessions()
  await sessions.save({
    sessionId: 'user-session',
    taskId: 'task-1',
    owner: 'user',
    state: 'running',
    userBusyReason: reason
  })
  return sessions
}

test('ensureConversation refuses a user-operated session and records why', async () => {
  const sessions = await userOwnedSession()
  const { orchestrator, agents } = createOrchestrator({ sessions })

  await assert.rejects(orchestrator.ensureConversation(baseTask()), {
    name: 'UserBusy',
    code: 'USER_BUSY'
  })

  assert.equal(agents.creates.length, 0, 'no second session may be created')
  const busy = orchestrator.busyRecords()
  assert.equal(busy.length, 1)
  assert.equal(busy[0].sessionId, 'user-session')
  assert.equal(busy[0].taskId, 'task-1')
  assert.equal(busy[0].reason, 'user is typing in this conversation')
})

test('isUserBusy distinguishes user and orchestrator ownership', () => {
  const { orchestrator, log } = createOrchestrator()

  assert.equal(orchestrator.isUserBusy({ sessionId: 's-user', owner: 'user' }), true)
  assert.equal(orchestrator.isUserBusy({ sessionId: 's-busy', userBusy: true, reason: 'manual takeover' }), true)
  assert.equal(orchestrator.isUserBusy({ sessionId: 's-orch', owner: 'orchestrator' }), false)

  assert.equal(orchestrator.busyRecords().length, 2)
  assert.equal(orchestrator.busyRecords()[1].reason, 'manual takeover')
  assert.ok(log.entries.some((entry) => entry.level === 'warn'))
})

test('drive returns refused for a user-operated session', async () => {
  const sessions = await userOwnedSession('user is editing the draft')
  const { orchestrator, agents } = createOrchestrator({ sessions })

  const result = await orchestrator.drive(baseTask())

  assert.equal(result.status, 'refused')
  assert.equal(result.reason, 'user_busy')
  assert.equal(agents.creates.length, 0)
  assert.deepEqual(
    orchestrator.reports().map((entry) => entry.phase),
    ['refused']
  )
})
