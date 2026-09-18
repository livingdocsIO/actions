import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {parseChecks, run} from './main.mjs'

function workspace(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'dependency-policy-'))
  t.after(() => rmSync(dir, {recursive: true}))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), {recursive: true})
    writeFileSync(join(dir, path), JSON.stringify(content, null, 2))
  }
  return dir
}

const inputs = (dir, overrides) => ({
  CHECK: 'engine,license',
  STRICT: 'true',
  CONFIG: '.github/dependency-policy.json',
  GITHUB_WORKSPACE: dir,
  ...overrides
})

const policy = {
  engines: {platforms: [{os: 'linux', cpu: 'x64'}]},
  licenses: {allow: ['MIT']}
}
const pkg = {name: 'app', version: '1.0.0', engines: {node: '>=22'}, dependencies: {a: '1.0.0'}}
const lock = {
  name: 'app',
  lockfileVersion: 3,
  packages: {
    '': pkg,
    'node_modules/a': {version: '1.0.0', engines: {node: '>=24'}, license: 'GPL-3.0'}
  }
}
const installed = {'node_modules/a/package.json': {name: 'a', version: '1.0.0', license: 'GPL-3.0'}}

test('reads .github/dependency-policy.json unless config names another file', (t) => {
  const dir = workspace(t, {
    '.github/dependency-policy.json': policy,
    'other/policy.json': {
      engines: {...policy.engines, exceptions: {a: {node: '>=24', reason: 'reviewed'}}}
    },
    'package.json': pkg,
    'package-lock.json': lock
  })

  const byDefault = run(inputs(dir, {CHECK: 'engine'}), dir)
  assert.equal(byDefault.failed, true)
  assert.match(byDefault.log, /^::error file=package-lock.json::a@1.0.0: requires node >=24/m)
  assert.match(byDefault.log, /in .github\/dependency-policy.json:/)

  const other = run(inputs(dir, {CHECK: 'engine', CONFIG: 'other/policy.json'}), dir)
  assert.equal(other.violations, 0)
})

test('the lockfile is read from the working directory, annotated relative to the workspace', (t) => {
  const dir = workspace(t, {
    '.github/dependency-policy.json': policy,
    'packages/app/package.json': pkg,
    'packages/app/package-lock.json': lock
  })
  const result = run(inputs(dir, {CHECK: 'engine', STRICT: 'false'}), join(dir, 'packages/app'))
  assert.equal(result.failed, false)
  assert.match(result.log, /^::warning file=packages\/app\/package-lock.json::a@1.0.0: /m)
})

test('license reads the installed tree through npm query', (t) => {
  const dir = workspace(t, {
    '.github/dependency-policy.json': policy,
    'package.json': pkg,
    'package-lock.json': lock,
    ...installed
  })
  const result = run(inputs(dir, {CHECK: 'license'}), dir)
  assert.equal(result.failed, true)
  assert.match(result.log, /^::error file=package-lock.json::a@1.0.0: declares "GPL-3.0"/m)
})

test('engine,license, the default, runs both checks', (t) => {
  const dir = workspace(t, {
    '.github/dependency-policy.json': policy,
    'package.json': pkg,
    'package-lock.json': lock,
    ...installed
  })
  const result = run(inputs(dir), dir)
  assert.equal(result.violations, 2)
  assert.equal(result.blocking, 2)
  assert.equal(result.failed, true)
  assert.match(result.log, /a@1.0.0: requires node >=24/)
  assert.match(result.log, /a@1.0.0: declares "GPL-3.0"/)
  assert.match(result.summary, /^## Engines check\n[^]*\n## License check\n/)
})

test('license fails on a tree nobody installed instead of passing it', (t) => {
  const dir = workspace(t, {
    '.github/dependency-policy.json': policy,
    'package.json': pkg,
    'package-lock.json': lock
  })
  assert.throws(
    () => run(inputs(dir, {CHECK: 'license'}), dir),
    /no dependencies are installed, run `npm ci`/
  )
})

test('check is a comma-separated list of engine and license', () => {
  assert.deepEqual(parseChecks('engine,license'), ['engine', 'license'])
  assert.deepEqual(parseChecks(' license , engine '), ['license', 'engine'])
  assert.deepEqual(parseChecks('engine,engine,'), ['engine'])
  for (const value of ['', ',', 'both', 'engines', 'engine,licenses']) {
    assert.throws(() => parseChecks(value), /check takes a list of engine, license/)
  }
})

test('bad inputs and a missing policy file are errors', (t) => {
  const dir = workspace(t, {'package-lock.json': lock})
  const check = (overrides) => () => run(inputs(dir, overrides), dir)
  assert.throws(check({CHECK: 'audit'}), /check takes a list of engine, license, got 'audit'/)
  assert.throws(check({STRICT: 'yes'}), /strict must be true or false/)
  assert.throws(check({}), /no policy file at .*\.github\/dependency-policy.json/)
})
