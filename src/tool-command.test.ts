import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { toolCommand } from './tool-command.ts'

test('tool arguments survive spaces, quotes, and shell metacharacters', () => {
  const args = ["a b's", '$env:USERPROFILE', 'a&b', 'a;b']
  const [file, commandArgs] = toolCommand(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args])
  const result = spawnSync(file, commandArgs, { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), args)
})

test('tool failure exit codes reach the caller', () => {
  const [file, args] = toolCommand(process.execPath, ['-e', 'process.exit(7)'])
  assert.equal(spawnSync(file, args, { windowsHide: true }).status, 7)
})
