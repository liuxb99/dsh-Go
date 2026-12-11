// Loads src/index.mjs against the fake Cordis context and drives the
// registered dsh-go surface without a live app.

import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, createRuntime, EXTENSION_POINTS, registerDshGoSurface } from '../../src/index.mjs'
import { createHarness } from './create-harness.mjs'

function viewStats(view) {
  let components = 0
  let depth = 0
  const walk = (node, level) => {
    if (node == null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) walk(child, level)
      return
    }
    if (typeof node.type === 'string') {
      components += 1
      depth = Math.max(depth, level)
      walk(node.children, level + 1)
      return
    }
    for (const value of Object.values(node)) walk(value, level)
  }
  walk(view, 1)
  return { components, depth }
}

test('[S01] plugin registers dshGo strip, panel and action', () => {
  const { ctx, fakes } = createHarness()
  apply(ctx)

  assert.ok(fakes.dshGo.strips.has('dispatch-status'))
  assert.ok(fakes.dshGo.panels.has('dispatch'))
  assert.ok(fakes.dshGo.handlers.has('open-dispatch'))

  const strip = fakes.dshGo.emitStrip('dispatch-status')
  assert.equal(strip.emitted.length, 1)
  assert.ok(Array.from(strip.emitted[0].text).length <= 24)

  const view = fakes.dshGo.renderPanel('dispatch')
  assert.equal(view.type, 'stack')
  const { components, depth } = viewStats(view)
  assert.ok(components <= 120, `too many components: ${components}`)
  assert.ok(depth <= 8, `view too deep: ${depth}`)
  assert.ok(JSON.stringify(view).length <= 32 * 1024, 'panel view over 32 KiB')

  assert.deepEqual(fakes.dshGo.emitAction('open-dispatch'), { open: 'panel:dispatch' })
  assert.deepEqual(fakes.dshGo.emitPanelAction('dispatch', 'refresh'), { refresh: true })
})

test('plugin degrades on a host without the dshGo bridge', () => {
  const { ctx, fakes, injections } = createHarness({ services: [] })
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(fakes.dshGo.strips.size, 0)
  assert.equal(injections.length, 1)
  assert.equal(injections[0].ran, false)
})

test('runtime publishes status to strip and panel subscribers', () => {
  const runtime = createRuntime({ capacity: 2 })
  const { fakes } = createHarness()
  const dispose = registerDshGoSurface(fakes.dshGo, runtime)

  const strip = fakes.dshGo.emitStrip('dispatch-status')
  assert.equal(strip.emitted.length, 1)
  assert.match(strip.emitted[0].text, /离线/)

  runtime.publish({ online: true, activeTasks: 1, capacity: 2, phase: 'running' })
  assert.equal(strip.emitted.length, 2)
  assert.match(strip.emitted.at(-1).text, /1\/2/)

  const data = fakes.dshGo.collectPanelData('dispatch')
  assert.equal(data.emitted.length, 1)
  runtime.publish({ activeTasks: 2 })
  assert.equal(data.emitted.length, 2)
  assert.equal(data.emitted.at(-1).activeTasks, 2)
  assert.equal(strip.emitted.length, 3)

  strip.cleanup()
  data.cleanup()
  dispose()
  runtime.publish({ activeTasks: 0 })
  assert.equal(strip.emitted.length, 3)
})

test('runtime rejects unknown or empty extension-point adapters', () => {
  const runtime = createRuntime()
  assert.throws(() => runtime.registerAdapter('nope', {}), /unknown extension point/)
  assert.throws(() => runtime.registerAdapter(EXTENSION_POINTS.directwork, null), /adapter/)
  const release = runtime.registerAdapter(EXTENSION_POINTS.directwork, { claim() {} })
  assert.deepEqual(runtime.status().adapters, ['directwork'])
  assert.ok(runtime.getAdapter(EXTENSION_POINTS.directwork))
  release()
  assert.deepEqual(runtime.status().adapters, [])
})
