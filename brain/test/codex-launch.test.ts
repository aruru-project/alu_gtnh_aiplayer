import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { codexCommand } from '../src/llm/codex-server.ts'

test('Windows starts the npm Codex entry point in PATH order without shell argument processing', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'codex launch '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const native = join(root, 'native')
  mkdirSync(native)
  writeFileSync(join(native, 'codex.exe'), '')

  for (const local of [false, true]) {
    const modules = join(root, local ? 'project' : 'prefix', 'node_modules')
    const bin = local ? join(modules, '.bin') : dirname(modules)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'codex.cmd'), '@exit /b 1')
    const entry = join(modules, '@openai', 'codex', 'bin', 'codex.js')
    mkdirSync(dirname(entry), { recursive: true })
    writeFileSync(entry, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    const args = ['-c', 'web_search="disabled"', 'spaces & punctuation']
    const [exe, ...prefix] = codexCommand({ Path: [bin, native].join(delimiter) })
    assert.deepEqual(JSON.parse(execFileSync(exe, [...prefix, ...args], { encoding: 'utf8' })), args)
    assert.deepEqual(codexCommand({ PATH: [native, bin].join(delimiter) }), [join(native, 'codex.exe')])
  }
})
