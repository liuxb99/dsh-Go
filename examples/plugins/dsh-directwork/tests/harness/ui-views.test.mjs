// View-shape checks for the declarative dsh-go surfaces.

import test from 'node:test'
import assert from 'node:assert/strict'
import { stripText, stripView, STRIP_MAX_CHARS } from '../../src/ui/status-strip.mjs'
import { panelView } from '../../src/ui/status-panel.mjs'

const cases = [
  {},
  { online: true, activeTasks: 0, capacity: 0 },
  { online: true, activeTasks: 123456, capacity: 987654 },
  { online: false, phase: 'blocked' },
  { online: true, activeTasks: 3, capacity: 4, lastReport: 'x'.repeat(500) },
]

test('strip text never exceeds the 24-character app limit', () => {
  for (const status of cases) {
    for (const locale of ['zh', 'en', 'zh-TW', 'en-US']) {
      const text = stripText(status, locale)
      assert.ok(Array.from(text).length <= STRIP_MAX_CHARS, `${locale}: ${text}`)
      const view = stripView(status, locale)
      assert.ok(Array.from(view.text).length <= STRIP_MAX_CHARS)
      assert.equal(view.icon, 'team')
    }
  }
})

test('panel view is v1, bounded and clamps long user text', () => {
  const view = panelView(cases.at(-1), { locale: 'en-US' })
  assert.equal(view.v, 1)
  assert.equal(view.type, 'stack')
  const json = JSON.stringify(view)
  assert.ok(json.length < 32 * 1024)
  const keyValue = view.children.find((child) => child.type === 'keyValue')
  for (const [, value] of keyValue.items) {
    assert.ok(Array.from(String(value)).length <= 60)
  }
  assert.ok(!json.includes('x'.repeat(100)), 'long report must be clamped')
})

test('panel view localizes and reports attached adapters', () => {
  const zh = panelView({ online: true, adapters: ['directwork', 'native'] }, { locale: 'zh' })
  assert.equal(zh.title, '远程派工')
  assert.match(JSON.stringify(zh), /已接入/)
  const en = panelView({ online: false }, { locale: 'en' })
  assert.equal(en.title, 'Remote dispatch')
  assert.match(JSON.stringify(en), /not wired yet/)
})
