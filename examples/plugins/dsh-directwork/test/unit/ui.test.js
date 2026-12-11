// R02-F: view builders + the dshGo surface driven through the kit test host.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import {
  clampText,
  createStatusStore,
  panelView,
  STRIP_MAX_CHARS,
  stripText,
  stripView,
} from '../../lib/ui.js'
import { apply, attachOptional, createServiceRegistry, OPTIONAL_SERVICES } from '../../lib/index.js'
import { loadTestingKit } from '../helpers/kit.js'

const root = fileURLToPath(new URL('../../', import.meta.url))

test('strip text is honest before any connection and short enough', () => {
  const state = createStatusStore().get()
  assert.equal(stripText(state, 'zh'), '派工：未连接')
  assert.ok(Array.from(stripView(state, 'zh').text).length <= STRIP_MAX_CHARS)
  assert.equal(stripView(state, 'zh').tone, 'warn')
})

test('strip text reflects store values, not fixed numbers', () => {
  const store = createStatusStore()
  store.update({ online: true, activeTasks: 2, capacity: 4 })
  assert.equal(stripText(store.get(), 'zh'), '派工：2/4 执行中')
  assert.equal(stripText(store.get(), 'en'), 'Dispatch: 2/4 active')
  store.update({ activeTasks: 0, capacity: 0 })
  assert.equal(stripText(store.get(), 'zh'), '派工：0/0 执行中')
})

test('clampText counts code points and marks truncation', () => {
  assert.equal(clampText('远程派工', 4), '远程派工')
  assert.equal(clampText('远程派工状态', 4), '远程派…')
  assert.equal(Array.from(clampText('x'.repeat(40), STRIP_MAX_CHARS)).length, STRIP_MAX_CHARS)
})

test('panel view shows only state-derived values', () => {
  const view = panelView(createStatusStore().get(), { locale: 'zh-CN' })
  assert.equal(view.v, 1)
  assert.equal(view.type, 'stack')
  const metric = view.children.find((child) => child.type === 'metric')
  assert.equal(metric.value, '未连接')
  const kv = view.children.find((child) => child.type === 'keyValue')
  assert.deepEqual(kv.items.map(([label]) => label), ['执行中', '容量', '排队', '上次同步'])
  assert.deepEqual(kv.items.map(([, value]) => value), ['0', '0', '0', '从未'])
  const list = view.children.find((child) => child.type === 'list')
  assert.equal(list.items[0].title, '暂无可用服务')
  assert.ok(!view.children.some((child) => child.type === 'callout'))
})

test('panel view reports real adapters and truncated errors', () => {
  const store = createStatusStore()
  store.update({ online: true, capacity: 1, activeTasks: 1, adapters: ['agents', 'llm'], lastError: 'x'.repeat(300) })
  const view = panelView(store.get(), { locale: 'en-US' })
  const list = view.children.find((child) => child.type === 'list')
  assert.deepEqual(list.items.map((item) => item.title), ['agents', 'llm'])
  const callout = view.children.find((child) => child.type === 'callout')
  assert.ok(callout)
  assert.ok(Array.from(callout.text).length <= 120)
})

test('optional services attach without being required', () => {
  const registry = createServiceRegistry()
  const listeners = new Map()
  const ctx = {
    get: () => undefined,
    on: (name, fn) => { listeners.set(name, fn) },
  }
  let attached = 0
  attachOptional(ctx, 'agents', (service) => { attached += 1; registry.set('agents', service) })
  assert.equal(attached, 0)
  listeners.get('internal/service')('llm', { name: 'llm' })
  assert.equal(attached, 0)
  listeners.get('internal/service')('agents', { name: 'agents' })
  assert.equal(attached, 1)
  assert.deepEqual(registry.names(), ['agents'])
  assert.ok(OPTIONAL_SERVICES.includes('worktrees'))
})

test('apply() registers the native surface on the kit host', async (t) => {
  const { createTestHost } = await loadTestingKit().catch((error) => {
    t.skip(error.message)
    return {}
  })
  if (!createTestHost) return

  const host = createTestHost({ dir: root })
  apply(host.ctx)

  const strip = host.subscribe('directwork-status', { sessionId: 's1' })
  assert.equal(strip.data.text, '派工：未连接')
  assert.deepEqual(strip.errors, [])

  const view = await host.view('directwork', { sessionId: 's1' })
  assert.equal(view.view.type, 'stack')
  assert.ok(view.stats.nodes > 0)

  const sync = await host.invoke('directwork-sync')
  assert.deepEqual(sync.effects, [{ type: 'toast', text: '尚未接入 DirectWork 客户端' }])
  const open = await host.invoke('directwork-open')
  assert.deepEqual(open.effects, [{ type: 'open', page: 'panel:directwork' }])

  const panelSync = await host.invoke('directwork', { action: 'sync' })
  assert.equal(panelSync.effects[0].type, 'toast')
})

test('apply() reports optional host services when present', async (t) => {
  const { createTestHost } = await loadTestingKit().catch((error) => {
    t.skip(error.message)
    return {}
  })
  if (!createTestHost) return

  const agents = { name: 'fake-agents' }
  const llm = { name: 'fake-llm' }
  const host = createTestHost({ dir: root, services: { agents, llm } })
  apply(host.ctx)
  const view = await host.view('directwork')
  const list = view.view.children.find((child) => child.type === 'list')
  assert.deepEqual(list.items.map((item) => item.title), ['agents', 'llm'])
})
