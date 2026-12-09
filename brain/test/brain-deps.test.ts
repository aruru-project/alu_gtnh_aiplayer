// tools/brain-deps decides what a deploy installs. A stand-in npm records how it was called and "installs" from a prepared folder.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { tmpDir } from './helpers.ts'

// The shell's form of a path: on Windows C:\dir is /c/dir there, and a drive colon would split PATH.
const posix = (path: string) => path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive: string) => '/' + drive.toLowerCase())
const script = posix(fileURLToPath(new URL('../../tools/brain-deps', import.meta.url)))
const sdk = '@anthropic-ai/claude-agent-sdk'
// The deploy scripts are for Linux. On Windows they run only from a Unix shell with a checkout that kept their line endings.
const skip = process.platform === 'win32' && spawnSync('bash', ['-n', script]).status !== 0

function setup(t: TestContext, pkg: object) {
  const { dir, cleanup } = tmpDir('brain-deps-')
  t.after(cleanup)
  const bin = join(dir, 'bin')
  const brain = join(dir, 'brain')
  const log = join(dir, 'npm.log')
  mkdirSync(bin)
  mkdirSync(brain)
  writeFileSync(join(brain, 'package.json'), JSON.stringify(pkg))
  writeFileSync(log, '')
  writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash\nexec "${posix(process.execPath)}" "$@"\n`)
  writeFileSync(join(bin, 'npm'), '#!/usr/bin/env bash\necho "$*" >>"$NPM_LOG"\n[[ -z ${NPM_STORE:-} ]] || cp -R "$NPM_STORE" node_modules\n')
  for (const name of ['node', 'npm']) chmodSync(join(bin, name), 0o755)
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, AIPLAYER_CLAUDE_SDK: 'auto', NPM_LOG: posix(log), ...env } })
  return {
    dir, brain,
    node: posix(join(bin, 'node')),
    install: (claude: 'yes' | 'no', store?: string) => run(['install', posix(brain), posix(join(bin, 'node')), claude], store ? { NPM_STORE: posix(store) } : {}),
    claude: (config: string, env: Record<string, string> = {}) => run(['claude', posix(brain), posix(join(bin, 'node')), posix(config)], env),
    npmCalls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
  }
}

// What npm would have put in node_modules: the SDK, and unless told otherwise the native program for this machine.
function store(dir: string, native = true) {
  const modules = join(dir, 'store')
  const js = join(modules, sdk)
  mkdirSync(js, { recursive: true })
  writeFileSync(join(js, 'package.json'), JSON.stringify({ name: sdk, type: 'module', exports: { '.': { default: './sdk.mjs' } } }))
  writeFileSync(join(js, 'sdk.mjs'), 'export function query() {}\n')
  if (native) {
    const program = join(modules, `${sdk}-${process.platform}-${process.arch}`)
    mkdirSync(program)
    writeFileSync(join(program, 'package.json'), '{}')
    if (process.platform === 'win32') copyFileSync(process.execPath, join(program, 'claude.exe'))
    else {
      writeFileSync(join(program, 'claude'), '#!/bin/sh\nexit 0\n')
      chmodSync(join(program, 'claude'), 0o755)
    }
  }
  return modules
}

test('a deploy without Claude never calls npm, and installs only the other dependencies when there are some', { skip }, t => {
  const optional = setup(t, { optionalDependencies: { [sdk]: '1.0.0' } })
  const left = optional.install('no')
  assert.equal(left.status, 0, left.stderr)
  assert.match(left.stdout, /Claude SDK: omitted/)
  assert.deepEqual(optional.npmCalls(), [])
  assert.equal(existsSync(join(optional.brain, 'node_modules')), false)

  const none = setup(t, { devDependencies: { typescript: '5' } })
  assert.equal(none.install('yes').status, 0)
  assert.deepEqual(none.npmCalls(), [])

  const legacy = setup(t, { dependencies: { other: '1.0.0' } })
  assert.equal(legacy.install('no').status, 0)
  assert.deepEqual(legacy.npmCalls(), ['ci --omit=dev --include=optional --no-audit --no-fund'])

  const other = setup(t, { dependencies: { other: '1.0.0' }, optionalDependencies: { [sdk]: '1.0.0' } })
  assert.equal(other.install('no').status, 0)
  assert.deepEqual(other.npmCalls(), ['ci --omit=dev --omit=optional --no-audit --no-fund'])
})

test('a deploy with Claude installs the SDK and stops when it or its native program is not there', { skip }, t => {
  const ok = setup(t, { optionalDependencies: { [sdk]: '1.0.0' } })
  const installed = ok.install('yes', store(ok.dir))
  assert.equal(installed.status, 0, installed.stderr)
  assert.match(installed.stdout, /Claude SDK: installed and checked/)
  assert.deepEqual(ok.npmCalls(), ['ci --omit=dev --include=optional --no-audit --no-fund'])

  // npm reports success when an optional dependency could not be fetched.
  const missing = setup(t, { optionalDependencies: { [sdk]: '1.0.0' } })
  mkdirSync(join(missing.dir, 'empty'))
  const failed = missing.install('yes', join(missing.dir, 'empty'))
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /nothing was deployed/)

  const noProgram = setup(t, { optionalDependencies: { [sdk]: '1.0.0' } })
  assert.notEqual(noProgram.install('yes', store(noProgram.dir, false)).status, 0)

  // A commit from before the SDK became optional needs it whatever the settings say.
  const required = setup(t, { dependencies: { [sdk]: '1.0.0' } })
  assert.equal(required.install('no', store(required.dir)).status, 0)
  assert.deepEqual(required.npmCalls(), ['ci --omit=dev --include=optional --no-audit --no-fund'])
})

test('Claude is wanted when the saved settings have a Claude subscription, unless the operator or the commit says otherwise', { skip }, t => {
  const h = setup(t, { optionalDependencies: { [sdk]: '1.0.0' } })
  const config = join(h.dir, 'config.json')
  const wanted = (env?: Record<string, string>) => h.claude(config, env).stdout.trim()
  assert.equal(wanted(), 'no')
  assert.equal(wanted({ AIPLAYER_CLAUDE_SDK: 'yes' }), 'yes')
  writeFileSync(config, JSON.stringify({ providers: [{ kind: 'openai-chat' }, { kind: 'codex-subscription' }] }))
  assert.equal(wanted(), 'no')
  writeFileSync(config, JSON.stringify({ providers: [{ kind: 'openai-chat' }, { kind: 'claude-subscription' }] }))
  assert.equal(wanted(), 'yes')
  assert.equal(wanted({ AIPLAYER_CLAUDE_SDK: 'no' }), 'no')
  assert.notEqual(h.claude(config, { AIPLAYER_CLAUDE_SDK: 'maybe' }).status, 0)

  // Settings that cannot be read stop the deploy, naming the file and never showing what is in it.
  writeFileSync(config, '{ "providers": [{ "apiKey": "sk-secret-value" ')
  const broken = h.claude(config)
  assert.notEqual(broken.status, 0)
  assert.match(broken.stderr, /config\.json whether a Claude subscription is configured: it is not valid JSON/)
  assert.doesNotMatch(broken.stdout + broken.stderr, /sk-secret-value|apiKey/)

  // The commit decides when it cannot run without the SDK or has no Claude backend; the settings are not read.
  assert.equal(setup(t, { dependencies: { [sdk]: '1.0.0' } }).claude(config, { AIPLAYER_CLAUDE_SDK: 'no' }).stdout.trim(), 'yes')
  assert.equal(setup(t, {}).claude(config, { AIPLAYER_CLAUDE_SDK: 'yes' }).stdout.trim(), 'no')
})
