/**
 * Host entry. Real DSH services are injected here; all logic lives in
 * ./probe.js so the test suite runs offline against stubs.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_PROBE_CONFIG,
  PROBE_STRIP_ID,
  PROBE_TOOL_NAME,
  attachProbeStrip,
  clipStripText,
  createProbeTeamTask,
  registerProbeTool,
  spawnProbeSession,
} from './probe.js'

export const name = 'native-probe'
/** Required: the probe is meaningless without a Team, a Session registry and tools. */
export const inject = ['agents', 'agentTeams', 'sessions', 'tools']

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULT_PROBE_CONFIG, ...config }

  const readStatus = () => {
    const agent = ctx.agents.roots()[0]
    const teamId = agent === undefined ? 'none' : ctx.agentTeams.membership(agent).id
    return {
      teamId: String(teamId),
      sessionId: agent === undefined ? 'none' : String(agent.id),
      provider: String(settings.provider),
      model: String(settings.model),
      cwd: String(settings.cwd ?? 'unset'),
      spawn: settings.spawn === true,
    }
  }

  // Tiny model-facing tool. Registered through defineTool so DSH validates the schema.
  ctx.tools.register(defineTool({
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
  }))

  // Optional explicit spawn: only when a config row enables it.
  if (settings.spawn === true) {
    ctx.effect(() => {
      let cancelled = false
      const run = async () => {
        const handle = await spawnProbeSession({ agents: ctx.agents, makeUserMessage: createUserMessage }, {
          sessionId: SessionId(crypto.randomUUID()),
          cwd: settings.cwd ?? process.cwd(),
          provider: settings.provider,
          model: settings.model,
          prompt: settings.prompt ?? 'native probe session',
        })
        if (cancelled) {
          await handle.dispose()
          return
        }
        await createProbeTeamTask(ctx, handle.agent, {
          subject: 'native probe task',
          description: 'created by probes/native-probe',
        })
      }
      run().catch(error => ctx.logger.warn(`native-probe: spawn failed: ${error?.message ?? error}`))
      return () => { cancelled = true }
    }, 'native-probe: spawn')
  }

  // dsh-go UI: register only inside ctx.inject(['dshGo']) so plain DSH hosts stay clean.
  ctx.inject(['dshGo'], uiCtx => {
    uiCtx.effect(() => attachProbeStrip(uiCtx, {
      readStatus: () => ({ text: clipStripText(`${settings.provider}/${settings.model}`), tone: 'info' }),
    }), `native-probe: strip ${PROBE_STRIP_ID}`)
  })
}
