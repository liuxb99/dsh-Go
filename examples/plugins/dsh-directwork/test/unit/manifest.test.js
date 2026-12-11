// R02-F: manifest shape, id uniqueness and native-surface declarations.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../../', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const patch = readFileSync(new URL('cordis.patch.yml', root), 'utf8')

const contributes = pkg.dshGo?.contributes ?? {}

function contributionIds() {
  const ids = []
  for (const [kind, rows] of Object.entries(contributes)) {
    for (const row of rows) ids.push({ kind, id: row.id })
  }
  return ids
}

test('package identity and entry points', () => {
  assert.equal(pkg.name, 'dsh-directwork')
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'lib/index.js')
  assert.match(pkg.engines.dsh, /0\.2\.1-rc\.2/)
  assert.match(pkg.engines.dsh, /<0\.3\.0-0/)
})

test('dsh bundle patch is declared and the patch row matches the package', () => {
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.match(patch, /- id: dsh-directwork/)
  assert.match(patch, /name: dsh-directwork/)
  const rows = patch.match(/^\s*- id: .+$/gm) ?? []
  assert.equal(rows.length, 1, 'exactly one insert row')
})

test('dshGo manifest declares the required surfaces', () => {
  assert.equal(pkg.dshGo.v, 1)
  assert.deepEqual(pkg.dshGo.title, { zh: '远程派工', en: 'Remote dispatch' })
  assert.deepEqual(contributes.panels.map((p) => p.id), ['directwork'])
  assert.deepEqual(contributes['composer.strip'].map((s) => s.id), ['directwork-status'])
  assert.deepEqual(contributes['composer.actions'].map((a) => a.id), ['directwork-open', 'directwork-sync'])
  assert.equal(contributes['composer.strip'][0].panel, 'directwork', 'strip opens an existing panel')
})

test('contribution ids are unique across every surface', () => {
  const ids = contributionIds().map((row) => row.id)
  assert.equal(new Set(ids).size, ids.length, `duplicate id in ${ids.join(', ')}`)
  for (const id of ids) assert.match(id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/)
})

test('titles and labels stay within the documented limits', () => {
  const limit = { 'composer.actions': 10, 'composer.strip': 24, panels: 16 }
  const length = (v) => Array.from(v).length
  for (const [kind, rows] of Object.entries(contributes)) {
    for (const row of rows) {
      const text = row.label ?? row.title ?? row.text
      if (text === undefined) continue // strip text comes from the data feed
      const max = limit[kind]
      assert.ok(max !== undefined, `unexpected surface ${kind}`)
      if (typeof text === 'string') assert.ok(length(text) <= max, `${kind}/${row.id}: ${text}`)
      else for (const [locale, value] of Object.entries(text)) {
        assert.ok(length(value) <= max, `${kind}/${row.id}/${locale}: ${value}`)
      }
    }
  }
})
