/**
 * Native DSH session primitives for dsh-directwork.
 *
 * Contract (docs/INTEGRATION-CONTRACT.md):
 *   openWorkSession({ cwd, preset, model, seed, resumeSessionId })
 *     -> { sessionId, agent, dispose }
 *   driveToIdle(agent, { signal, timeoutMs }) -> { status, lastMessage }
 *
 * The contract intentionally does not pass a Cordis context. A host plugin
 * binds its context once with bindNativeSession(ctx); every call after that
 * uses the bound context. A caller may also pass `ctx` explicitly.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

/** Producer source kind recorded on every message this module sends. */
export const SOURCE_KIND = 'plugin:dsh-directwork'

let boundContext

/**
 * Bind the Cordis context used by this module. Called once from the host
 * plugin's apply(). Returns an unbind function.
 * @param {object} ctx Cordis context of the host plugin.
 */
export function bindNativeSession(ctx) {
  if (ctx === undefined || ctx === null) throw new Error('bindNativeSession: ctx is required')
  boundContext = ctx
  return () => {
    if (boundContext === ctx) boundContext = undefined
  }
}

function contextOf(options = {}) {
  const ctx = options.ctx ?? boundContext
  if (ctx === undefined) {
    throw new Error('dsh-directwork: no Cordis context; call bindNativeSession(ctx) first or pass ctx')
  }
  return ctx
}

/**
 * Normalize a model request into { provider, model }.
 * Accepts { provider, model }, a bare model id (searched across configured
 * providers), or undefined (the deployment default selection).
 */
export async function resolveModelSelection(ctx, model) {
  if (model !== undefined && model !== null && typeof model === 'object') {
    if (typeof model.provider !== 'string' || typeof model.model !== 'string') {
      throw new Error('model object needs string provider and model')
    }
    return { provider: model.provider, model: model.model }
  }
  if (model === undefined || model === null || model === '') {
    const current = ctx.agentDefaultModel?.currentSelection?.()
    return current === undefined ? undefined : { provider: current.provider, model: current.model }
  }
  if (typeof model !== 'string') throw new Error('model must be a string id or { provider, model }')
  const available = []
  // LLM adapters may register a few ticks after the host plugin activates;
  // poll briefly before declaring the model unknown.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    available.length = 0
    for (const provider of ctx.llm.listProviders()) {
      let models
      try {
        models = await ctx.llm.listModels(provider.id)
      } catch {
        continue
      }
      for (const entry of models) available.push(`${provider.id}/${entry.id}`)
      if (models.some(entry => entry.id === model)) return { provider: provider.id, model }
    }
    if (available.length > 0 || attempt === 49) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`model "${model}" is not advertised by any configured provider (available: ${available.join(', ') || 'none'})`)
}

/**
 * Create (or resume) a root work session with cwd, optional preset mount and a
 * pinned model route.
 */
export async function openWorkSession(options = {}) {
  const ctx = contextOf(options)
  const { cwd, preset, model, seed, resumeSessionId, signal, sessionId } = options
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) {
    throw new Error('openWorkSession: cwd must be an absolute path')
  }
  const selection = await resolveModelSelection(ctx, model)
  const agentOptions = selection === undefined ? {} : { provider: selection.provider, model: selection.model }

  const setup = async agentCtx => {
    if (preset === undefined || preset === null) return
    if (ctx.agentPresets === undefined) throw new Error('openWorkSession: preset requested but agentPresets is not mounted')
    await ctx.agentPresets.mount(agentCtx, preset)
  }

  let handle
  if (resumeSessionId !== undefined) {
    handle = await ctx.agents.resume({
      resumeSessionId: SessionId(String(resumeSessionId)),
      agentOptions,
      setup,
      ...(signal === undefined ? {} : { signal }),
    })
  } else {
    handle = await ctx.agents.create({
      sessionId: SessionId(sessionId ?? crypto.randomUUID()),
      agentOptions,
      meta: { cwd, ...(preset === undefined || preset === null ? {} : { agentPreset: preset }) },
      ...(seed === undefined ? {} : { seed }),
      setup,
      ...(signal === undefined ? {} : { signal }),
    })
  }
  return {
    sessionId: String(handle.agent.id),
    agent: handle.agent,
    dispose: () => handle.dispose(),
  }
}

/**
 * Read the last assistant message text from an agent's session surface.
 * @returns {{ text: string, content: unknown[], message: object|undefined }}
 */
export function readLastAssistantMessage(agent) {
  const messages = agent.session.deriveMessages()
  const summary = messages.map(message => ({
    role: message.role,
    text: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('').slice(0, 200),
  }))
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'assistant') continue
    const content = message.content ?? []
    const text = content.filter(block => block.type === 'text').map(block => block.text).join('')
    return { text, content, message, messages: summary }
  }
  return { text: '', content: [], message: undefined, messages: summary }
}

/**
 * Send one natural-language prompt to a session (durably flushed) and wait
 * until the agent is idle again.
 * @returns {{ status: 'idle'|'timeout'|'aborted'|'error', lastMessage: string,
 *   message?: object, elapsedMs: number, error?: string }}
 */
export async function driveToIdle(agent, options = {}) {
  const { signal, timeoutMs = 600000, prompt } = options
  const startedAt = Date.now()

  // Wait for the turn/end of the turn that consumes our prompt. whenIdle()
  // alone can resolve before a freshly queued turn starts (observed on a
  // resumed agent), so the durable turn boundary is the signal of record.
  const startSeq = agent.session.seq
  let settleTurn
  let turnReason
  const turnDone = new Promise(resolve => { settleTurn = resolve })
  const off = agent.ctx.on('session/event', (session, event) => {
    if (session !== agent.session) return
    if (event.type === 'turn/end' && event.seq >= startSeq) {
      turnReason = event.data?.reason
      settleTurn('idle')
    }
  })

  let timer
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs) })
  let onAbort
  const aborted = new Promise(resolve => {
    if (signal === undefined) return
    if (signal.aborted) { resolve('aborted'); return }
    onAbort = () => resolve('aborted')
    signal.addEventListener('abort', onAbort, { once: true })
  })

  let outcome
  try {
    if (prompt !== undefined) {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: String(prompt) }],
        source: { kind: SOURCE_KIND },
      }))
      if (options.ctx?.sessions !== undefined) await options.ctx.sessions.flush(agent.session)
    }
    outcome = await Promise.race([turnDone, timeout, aborted])
  } catch (error) {
    const last = readLastAssistantMessage(agent)
    return { status: 'error', lastMessage: last.text, message: last.message, messages: last.messages, messageCount: last.messages.length, elapsedMs: Date.now() - startedAt, error: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    if (typeof off === 'function') off()
  }

  if (outcome !== 'idle') {
    agent.cancel({ kind: outcome === 'timeout' ? 'timeout' : 'aborted' })
    await Promise.race([agent.whenIdle().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000))])
  }
  const last = readLastAssistantMessage(agent)
  return { status: outcome, reason: turnReason, lastMessage: last.text, message: last.message, messages: last.messages, messageCount: last.messages.length, elapsedMs: Date.now() - startedAt }
}

/** Build the plugin-owned user message used by driveToIdle. */
export function createWorkPrompt(text) {
  return createUserMessage({
    content: [{ type: 'text', text: String(text) }],
    source: { kind: SOURCE_KIND },
  })
}
