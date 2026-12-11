/**
 * Minimal probe plugin: proves a plugin can programmatically
 *   create session -> mount preset -> pin free model -> send prompt ->
 *   run to idle -> read final reply
 * with no human tap or typing.
 *
 * It is loaded through a profile patch overlay (see the R06 report) and
 * writes one JSON evidence file. It only runs when config.run === true.
 */
import { writeFileSync } from 'node:fs'
import { bindNativeSession, driveToIdle, openWorkSession } from '../../../lib/native/session.js'

export const name = 'dsh-directwork-session-probe'
export const inject = ['agents', 'sessions', 'llm', 'agentPresets']

export function apply(ctx, config = {}) {
  bindNativeSession(ctx)
  if (config.run !== true) return

  ctx.effect(() => {
    let cancelled = false
    const run = async () => {
      const startedAt = Date.now()
      const evidence = {
        probe: 'r06-a-native-session',
        startedAt: new Date(startedAt).toISOString(),
        cwd: config.cwd,
        preset: config.preset,
        requestedModel: config.model,
      }
      let handle
      try {
        handle = await openWorkSession({
          cwd: config.cwd,
          preset: config.preset,
          model: config.model,
          resumeSessionId: config.resumeSessionId,
        })
        evidence.sessionId = handle.sessionId
        evidence.selected = handle.agent.model.current()
        evidence.provider = evidence.selected?.provider
        evidence.model = evidence.selected?.model
        evidence.prompt = config.prompt
        evidence.composedPreset = ctx.agentPresets.composedPreset(handle.agent.ctx)
        if (config.rawFollowup === true) {
          // Simulate a dispatch plugin that queues a bare message (no id).
          handle.agent.followup({
            role: 'user',
            content: [{ type: 'text', text: config.rawText ?? 'raw dispatch message without id' }],
            source: { kind: 'directwork', dispatchId: 'r07-c2-plugin-dedup-C', taskId: 'r07c2-c' },
          })
        }
        const result = await driveToIdle(handle.agent, {
          prompt: config.rawFollowup === true ? undefined : config.prompt,
          timeoutMs: config.timeoutMs ?? 180000,
          ctx,
        })
        evidence.status = result.status
        evidence.turnReason = result.reason
        evidence.lastMessage = result.lastMessage
        evidence.messageCount = result.messageCount
        evidence.messages = result.messages
        evidence.elapsedMs = result.elapsedMs
        evidence.totalElapsedMs = Date.now() - startedAt
      } catch (error) {
        evidence.status = 'error'
        evidence.error = String(error?.stack ?? error)
        evidence.totalElapsedMs = Date.now() - startedAt
      } finally {
        if (handle !== undefined) await handle.dispose().catch(() => {})
      }
      evidence.finishedAt = new Date().toISOString()
      if (config.out !== undefined) writeFileSync(config.out, `${JSON.stringify(evidence, null, 2)}\n`)
      ctx.logger.info(`session-probe: ${evidence.status} ${evidence.sessionId ?? ''} ${config.out ?? ''}`)
      if (!cancelled && config.exitWhenDone === true) process.exit(evidence.status === 'idle' ? 0 : 1)
    }
    run().catch(error => ctx.logger.warn(`session-probe: run failed: ${error?.message ?? error}`))
    return () => { cancelled = true }
  }, 'session-probe: run once')
}
