// The DSH Go side of the E2E loop, shared by both drivers.
//
// One task goes through the same stages in every driver:
//   claimed -> conversation opened -> free model selected -> executed ->
//   result reported -> next claimed
//
// The DSH-side dependencies are injected, so the harness can run with fakes
// today and with A/C's real session/team modules once they are merged:
//   { openConversation, selectModel, execute }
//
// This module never talks to a phone, a model provider or DirectWork itself.

/** Models this host may use. Paid models are never a fallback (DECISIONS D7). */
export const FREE_MODEL_ALLOWLIST = Object.freeze(['subq-savant-1.4-free'])

export function isFreeModel(model) {
  return typeof model === 'string' && model.endsWith('-free')
}

/**
 * Pick a free model from what the host reports. Throws instead of silently
 * falling back to a paid model.
 */
export function selectFreeModel(available, allowlist = FREE_MODEL_ALLOWLIST) {
  const free = (Array.isArray(available) ? available : []).filter(isFreeModel)
  const allowed = free.filter((model) => allowlist.includes(model))
  if (allowed.length === 0) {
    throw new Error(
      `no allowlisted free model available (host: ${free.join(', ') || 'none'}; allowlist: ${allowlist.join(', ')})`,
    )
  }
  return allowed[0]
}

/** Deterministic stand-in for a real DSH Agent + Session. */
export function openFakeConversation({ task, cwd, preset = 'default' }) {
  return {
    id: `conv-${task.id}`,
    cwd,
    preset,
    seed: task.prompt,
    turns: [],
  }
}

/**
 * Deterministic stand-in for the model turn. It only depends on the prompt, so
 * a run is reproducible; it never claims to be a real model.
 */
export async function executeFakeTurn(conversation, { model }) {
  const prompt = String(conversation.seed ?? '')
  const words = prompt.trim().split(/\s+/).filter(Boolean)
  const output = `[fake:${model}] ${words.length} words: ${words.slice(0, 8).join(' ')}`
  conversation.turns.push({ role: 'assistant', model, output })
  return output
}

/**
 * Run one task through the DSH Go stages.
 * Returns the result record that is written back to DirectWork.
 */
export async function runTask(task, deps = {}) {
  const openConversation = deps.openConversation ?? openFakeConversation
  const selectModel = deps.selectModel ?? selectFreeModel
  const execute = deps.execute ?? executeFakeTurn
  const availableModels = deps.availableModels ?? ['subq-savant-1.4-free', 'paid-model-x']

  const startedAt = new Date().toISOString()
  const conversation = await openConversation({
    task,
    cwd: deps.cwd ?? process.cwd(),
    preset: deps.preset,
  })
  const model = selectModel(availableModels)
  const output = await execute(conversation, { model, task })
  const finishedAt = new Date().toISOString()

  return {
    taskId: task.id,
    dispatchId: task.dispatchId ?? task.id,
    conversationId: conversation.id,
    cwd: conversation.cwd,
    preset: conversation.preset,
    model,
    freeModel: isFreeModel(model),
    output,
    startedAt,
    finishedAt,
  }
}
