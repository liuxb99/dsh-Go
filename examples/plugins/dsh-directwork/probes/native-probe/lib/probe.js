/**
 * Pure probe logic, deliberately free of DSH imports so `node --test` runs
 * offline with stub services. `lib/index.js` supplies the real services.
 */

/** Tool name registered by the probe. */
export const PROBE_TOOL_NAME = 'native_probe_status'
/** dsh-go strip id declared in package.json#dshGo.contributes["composer.strip"]. */
export const PROBE_STRIP_ID = 'probe-status'
/** Producer-owned message source kind (v4 session format). */
export const PROBE_SOURCE_KIND = 'plugin:native-probe'

/** Defaults; the cordis.patch.yml row overrides them. */
export const DEFAULT_PROBE_CONFIG = Object.freeze({
  spawn: false,
  provider: 'subq',
  model: 'subq-savant-1.4-free',
  cwd: undefined,
})

/**
 * Session header cwd must be absolute (dsh-session header validator).
 * @param {string} cwd
 * @returns {string} the same path
 */
export function assertAbsoluteCwd(cwd) {
  if (typeof cwd !== 'string' || cwd === '') {
    throw new TypeError('probe cwd must be a non-empty string')
  }
  if (!cwd.startsWith('/')) {
    throw new TypeError(`probe cwd must be an absolute path, got "${cwd}"`)
  }
  return cwd
}

/**
 * Build the exact `ctx.agents.create` options the probe uses.
 * @param {{sessionId: string, cwd: string, provider: string, model: string}} spec
 */
export function probeSessionOptions({ sessionId, cwd, provider, model }) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new TypeError('probe sessionId is required')
  }
  return {
    sessionId,
    agentOptions: { provider, model },
    meta: { cwd: assertAbsoluteCwd(cwd) },
  }
}

/**
 * Create one root Session with `meta.cwd` and a pinned model, then optionally
 * queue the first prompt.
 * @param {object} deps
 * @param {{create: Function}} deps.agents
 * @param {(input: object) => object} deps.makeUserMessage
 * @param {object} spec
 */
export async function spawnProbeSession(deps, spec) {
  const { agents, makeUserMessage } = deps
  const options = probeSessionOptions(spec)
  if (typeof spec.setup === 'function') options.setup = spec.setup
  const handle = await agents.create(options)
  if (typeof spec.prompt === 'string' && spec.prompt !== '') {
    handle.agent.followup(makeUserMessage({
      content: [{ type: 'text', text: spec.prompt }],
      source: { kind: PROBE_SOURCE_KIND },
    }))
  }
  return handle
}

/**
 * Register a tiny read-only tool through `ctx.tools.register`.
 * @param {{tools: {register: Function}}} ctx
 * @param {{readStatus: () => object}} options
 */
export function registerProbeTool(ctx, { readStatus }) {
  return ctx.tools.register({
    name: PROBE_TOOL_NAME,
    description: 'Report the native probe configuration: team id, pinned model, cwd, spawn switch.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          teamId: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          provider: { type: 'string', required: true },
          model: { type: 'string', required: true },
          cwd: { type: 'string', required: true },
          spawn: { type: 'boolean', required: true },
        },
      },
    },
    async execute() {
      return readStatus()
    },
  })
}

/**
 * Clip strip text to the dsh-go limit (24 characters).
 * @param {string} text
 */
export function clipStripText(text) {
  const chars = [...String(text)]
  return chars.length <= 24 ? chars.join('') : chars.slice(0, 23).join('') + '…'
}

/**
 * Register the composer strip. Returns the bridge's disposer when it has one.
 * @param {{dshGo: {strip: Function}}} ctx
 * @param {{readStatus: () => {text: string, tone?: string}}} options
 */
export function attachProbeStrip(ctx, { readStatus }) {
  const dispose = ctx.dshGo.strip(PROBE_STRIP_ID, (scope, emit) => {
    const status = readStatus()
    emit({ text: clipStripText(status.text), icon: 'puzzle', ...(status.tone === undefined ? {} : { tone: status.tone }) })
    return () => {}
  })
  return typeof dispose === 'function' ? dispose : () => {}
}

/**
 * Create one team task on the caller's Team board.
 * @param {{agentTeams: {createTask: Function}}} ctx
 * @param {object} agent exact live Agent (Team membership is the credential)
 * @param {{subject: string, description: string}} request
 */
export function createProbeTeamTask(ctx, agent, request) {
  return ctx.agentTeams.createTask(agent, {
    subject: request.subject,
    description: request.description,
  })
}

/**
 * One end-to-end probe pass against whatever services are supplied.
 * @param {object} ctx services: agents, tools, agentTeams, dshGo
 * @param {object} options
 */
export async function runProbe(ctx, options) {
  const {
    makeUserMessage,
    sessionId,
    cwd,
    provider,
    model,
    prompt,
    subject = 'native probe task',
    description = 'created by probes/native-probe',
    agent,
  } = options

  const handle = await spawnProbeSession({ agents: ctx.agents, makeUserMessage }, {
    sessionId, cwd, provider, model, prompt,
  })
  const task = await createProbeTeamTask(ctx, agent ?? handle.agent, { subject, description })
  const emitted = []
  const dispose = attachProbeStrip(ctx, {
    readStatus: () => ({ text: `${provider}/${model}`, tone: 'info' }),
  })
  // A stub bridge exposes the registered handler so the probe can fire it once.
  const handler = ctx.dshGo.handlers?.get(PROBE_STRIP_ID)
  if (typeof handler === 'function') handler({}, (value) => emitted.push(value))
  dispose()
  return { handle, task, emitted }
}
