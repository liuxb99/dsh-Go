// Locate the dsh-go plugin kit shipped with the phone app's DSH install.
// Tests run on the phone; on a host without the kit they fail with a clear
// message instead of a module-resolution stack.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function kitDir() {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(dshHome, 'skills', 'dsh-go-plugin', 'kit')
}

export async function loadTestingKit() {
  const file = join(kitDir(), 'lib', 'testing.js')
  if (!existsSync(file)) {
    throw new Error(
      `dsh-go plugin kit not found at ${file}; set DSH_HOME to the DSH install that ships the dsh-go-plugin skill`,
    )
  }
  return import(pathToFileURL(file).href)
}
