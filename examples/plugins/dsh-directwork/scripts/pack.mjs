#!/usr/bin/env node
// Packages the plugin directory as an npm tarball under dist/.
// The dsh-go app installs a plugin directory, so the tarball is an archive of
// the same files (src/, cordis.patch.yml, package.json).

import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
mkdirSync(new URL('../dist/', import.meta.url), { recursive: true })

const result = spawnSync('npm', ['pack', '--pack-destination', 'dist'], {
  cwd: ROOT,
  stdio: 'inherit',
})
process.exit(result.status ?? 1)
