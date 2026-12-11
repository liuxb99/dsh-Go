// Fake `ctx.agentTeams` service with compare-and-set task updates.
// Mirrors the documented service surface (membership, spawnTeammate,
// sendMessage, createTask/getTask/listTasks/updateTask/waitForChange).

let seq = 0

export class FakeAgentTeams {
  constructor() {
    this.members = []
    this.tasks = new Map()
    this.messages = []
    this.waiters = []
    this.interrupts = []
  }

  membership(agent) {
    if (!agent) return undefined
    return { root: agent.id, id: agent.id, role: 'lead', name: 'lead' }
  }

  tryMembership(agent) {
    return this.membership(agent)
  }

  listMembers() {
    return [...this.members]
  }

  async spawnTeammate(caller, request = {}) {
    if (!caller) throw new Error('caller agent is required')
    if (!request.name) throw new Error('name is required')
    const member = {
      id: `member-${++seq}`,
      name: request.name,
      role: 'teammate',
      context: request.context ?? 'fresh',
      prompt: request.prompt ?? '',
    }
    this.members.push(member)
    return { member }
  }

  async sendMessage(caller, { target, content } = {}) {
    if (!caller) throw new Error('caller agent is required')
    if (!target) throw new Error('target is required')
    const message = { id: `msg-${++seq}`, target, content }
    this.messages.push(message)
    return { messageId: message.id }
  }

  async createTask(caller, request = {}) {
    if (!caller) throw new Error('caller agent is required')
    if (!request.subject) throw new Error('subject is required')
    const task = {
      id: `task-${++seq}`,
      subject: request.subject,
      description: request.description ?? '',
      status: 'pending',
      revision: 1,
      blocked_by: [...(request.blocked_by ?? [])],
      owner: null,
    }
    this.tasks.set(task.id, task)
    return { ...task }
  }

  getTask(caller, id) {
    const task = this.tasks.get(id)
    if (!task) throw new Error(`unknown task: ${id}`)
    return { ...task }
  }

  listTasks() {
    return [...this.tasks.values()].map((task) => ({ ...task }))
  }

  async updateTask(caller, request = {}) {
    const task = this.tasks.get(request.task_id)
    if (!task) throw new Error(`unknown task: ${request.task_id}`)
    if (request.expected_revision != null && request.expected_revision !== task.revision) {
      const error = new Error('stale revision')
      error.code = 'stale_revision'
      throw error
    }
    const action = request.action
    if (action === 'claim') {
      if (task.owner) throw new Error('already claimed')
      task.owner = request.owner ?? caller.id
      task.status = 'in_progress'
    } else if (action === 'complete') {
      task.status = 'completed'
    } else if (action === 'release') {
      task.owner = null
      task.status = 'pending'
    } else if (action === 'reassign') {
      task.owner = request.assignee ?? null
    } else {
      throw new Error(`unsupported action: ${action}`)
    }
    task.revision += 1
    for (const waiter of this.waiters.splice(0)) waiter({ taskId: task.id, revision: task.revision })
    return { ...task }
  }

  waitForChange(_caller, _timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'))
      this.waiters.push(resolve)
    })
  }

  interrupt(_caller, targetName) {
    this.interrupts.push(targetName)
    return { previousStatus: 'running' }
  }
}
