#!/usr/bin/env node
// Runs the harness test suite and prints the honest acceptance table for the
// user's ten Android scenarios. Device scenarios are never marked PASS from a
// unit/integration test: a passing harness test with a device-only gap is
// PARTIAL, and a scenario without a test is NOT_TESTED.
//
// Exit code: 0 when every mapped scenario is PASS/PARTIAL/NOT_TESTED and the
// suite itself passed; 1 on any FAIL or test-runner failure.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCENARIOS } from '../tests/harness/acceptance-map.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

// --- terminal width (CJK counts as two columns) ----------------------------
const wide = /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/

function displayWidth(text) {
  let width = 0
  for (const char of String(text)) width += wide.test(char) ? 2 : 1
  return width
}

function pad(text, width) {
  const value = String(text)
  return value + ' '.repeat(Math.max(0, width - displayWidth(value)))
}

// --- run the test suite ----------------------------------------------------
const testArgs = ['--test', '--test-reporter=tap', 'tests/harness/*.test.mjs']
const run = spawnSync(process.execPath, testArgs, { cwd: ROOT, encoding: 'utf8' })
const tap = `${run.stdout ?? ''}\n${run.stderr ?? ''}`

const byTag = new Map()
const all = []
for (const line of tap.split('\n')) {
  const match = line.match(/^(not ok|ok)\s+\d+\s+-\s+(.*)$/)
  if (!match) continue
  const ok = match[1] === 'ok'
  const name = match[2].trim()
  all.push({ name, ok })
  const tag = name.match(/\[(S\d{2})\]/)?.[1]
  if (!tag) continue
  const list = byTag.get(tag) ?? []
  list.push({ name, ok })
  byTag.set(tag, list)
}

function statusFor(scenario) {
  const results = scenario.testTag ? byTag.get(scenario.testTag) ?? [] : []
  if (results.length === 0) return 'NOT_TESTED'
  if (results.some((result) => !result.ok)) return 'FAIL'
  if (scenario.deviceGap) return 'PARTIAL'
  return 'PASS'
}

const rows = SCENARIOS.map((scenario) => ({ ...scenario, status: statusFor(scenario) }))
const counts = rows.reduce((acc, row) => {
  acc[row.status] = (acc[row.status] ?? 0) + 1
  return acc
}, {})

// --- optional dsh-go plugin checker --------------------------------------
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const checker = join(dshHome, 'skills/dsh-go-plugin/kit/bin/check.mjs')
let checkerResult = null
if (existsSync(checker)) {
  const check = spawnSync(process.execPath, [checker, ROOT, '--load'], { cwd: ROOT, encoding: 'utf8' })
  checkerResult = {
    ok: check.status === 0,
    output: `${check.stdout ?? ''}${check.stderr ?? ''}`.trim(),
  }
}

// --- print ----------------------------------------------------------------
console.log('dsh-directwork acceptance matrix')
console.log(`host: ${process.platform}/${process.arch}  node ${process.version}`)
console.log('')

const idWidth = 4
const layerWidth = 12
const statusWidth = 11
console.log(`${pad('ID', idWidth)} ${pad('LAYER', layerWidth)} ${pad('STATUS', statusWidth)} SCENARIO`)
console.log(`${'-'.repeat(idWidth)} ${'-'.repeat(layerWidth)} ${'-'.repeat(statusWidth)} ${'-'.repeat(30)}`)
for (const row of rows) {
  const title = `${row.title} (${row.titleEn})`
  console.log(`${pad(row.id, idWidth)} ${pad(row.layer, layerWidth)} ${pad(row.status, statusWidth)} ${title}`)
}

console.log('')
console.log(`summary: ${['PASS', 'PARTIAL', 'FAIL', 'NOT_TESTED'].map((key) => `${key}=${counts[key] ?? 0}`).join('  ')}`)

const gaps = rows.filter((row) => row.deviceGap)
if (gaps.length) {
  console.log('')
  console.log('device-only gaps (never counted as PASS):')
  for (const row of gaps) console.log(`- ${row.id}: ${row.deviceGap}`)
}

const passed = all.filter((result) => result.ok).length
console.log('')
console.log(`harness tests: ${passed}/${all.length} passed${run.status === 0 ? '' : ` (runner exit ${run.status})`}`)
if (all.length === 0 || run.status !== 0) {
  console.log('--- tap output (tail) ---')
  console.log(tap.trim().split('\n').slice(-25).join('\n'))
}

if (checkerResult) {
  console.log('')
  console.log(`plugin checker: ${checkerResult.ok ? 'PASS' : 'FAIL'}`)
  if (!checkerResult.ok) console.log(checkerResult.output.split('\n').slice(-25).join('\n'))
} else {
  console.log('')
  console.log(`plugin checker: NOT_TESTED (not found at ${checker})`)
}

const failed = rows.filter((row) => row.status === 'FAIL').length
process.exit(failed > 0 || run.status !== 0 || (checkerResult && !checkerResult.ok) ? 1 : 0)
