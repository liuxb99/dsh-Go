// Static checks for the plugin manifest and the Cordis patch row.
// No app, engine or network needed.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const ROOT = new URL('../../', import.meta.url)
const readJson = async (name) => JSON.parse(await readFile(new URL(name, ROOT), 'utf8'))
const readText = async (name) => readFile(new URL(name, ROOT), 'utf8')

const SLOT_LIMITS = {
  'composer.actions': { max: 2, label: 10, required: ['id', 'label'] },
  'message.actions': { max: 2, label: 12, required: ['id', 'label'] },
  'composer.strip': { max: 1, text: 24, required: ['id'] },
  panels: { max: 4, title: 16, required: ['id', 'title'] },
  'composer.tools': { max: 2, label: 8, required: ['id', 'label'] },
  'session.actions': { max: 2, label: 12, required: ['id', 'label'] },
  'turn.note': { max: 1, required: ['id'] },
}

const localizedLength = (value) => {
  if (typeof value === 'string') return Array.from(value).length
  if (value && typeof value === 'object') {
    return Math.max(...Object.values(value).map((entry) => Array.from(String(entry)).length))
  }
  return 0
}

test('manifest: package.json declares the dsh-directwork plugin', async () => {
  const pkg = await readJson('package.json')
  assert.equal(pkg.name, 'dsh-directwork')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'lib/index.js')
  assert.match(pkg.engines.node, />=22/)
  assert.ok(pkg.scripts.test)
  assert.ok(pkg.scripts.check)
  assert.ok(pkg.scripts.e2e)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dshGo.v, 1)
  assert.ok(localizedLength(pkg.dshGo.title) <= 24)
})

test('manifest: dshGo contributions respect slot limits and unique ids', async () => {
  const pkg = await readJson('package.json')
  const contributions = pkg.dshGo.contributes
  const ids = new Map()
  for (const [slot, entries] of Object.entries(contributions)) {
    const limits = SLOT_LIMITS[slot]
    assert.ok(limits, `unexpected slot: ${slot}`)
    assert.ok(Array.isArray(entries), `${slot} must be an array`)
    assert.ok(entries.length <= limits.max, `${slot} has ${entries.length} > ${limits.max}`)
    for (const entry of entries) {
      for (const field of limits.required) assert.ok(entry[field] != null, `${slot} missing ${field}`)
      assert.match(entry.id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/, `bad id: ${entry.id}`)
      assert.ok(!ids.has(entry.id), `duplicate id across slots: ${entry.id}`)
      ids.set(entry.id, slot)
      if (limits.label != null && entry.label != null) {
        assert.ok(localizedLength(entry.label) <= limits.label, `${entry.id} label too long`)
      }
      if (limits.title != null) {
        assert.ok(localizedLength(entry.title) <= limits.title, `${entry.id} title too long`)
      }
      if (limits.text != null && entry.text != null) {
        assert.ok(localizedLength(entry.text) <= limits.text, `${entry.id} text too long`)
      }
      if (entry.panel != null) assert.ok(contributions.panels.some((panel) => panel.id === entry.panel))
      if (entry.placement != null) {
        const placements = Array.isArray(entry.placement) ? entry.placement : [entry.placement]
        for (const placement of placements) {
          assert.ok(['session.tab', 'features', 'chat.panel', 'plugin'].includes(placement))
        }
      }
    }
  }
})

test('manifest: cordis.patch.yml inserts exactly this plugin name', async () => {
  const pkg = await readJson('package.json')
  const patch = await readText('cordis.patch.yml')
  assert.match(patch, /^-\s*insert:/m)
  assert.match(patch, new RegExp(`name:\\s*${pkg.name}`))
  assert.match(patch, /id:\s*dsh-directwork/)
})
