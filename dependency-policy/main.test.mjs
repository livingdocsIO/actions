import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {run} from './main.mjs'

function workspace(files) {
  const dir = mkdtempSync(join(tmpdir(), 'dependency-policy-'))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), {recursive: true})
    writeFileSync(join(dir, path), JSON.stringify(content, null, 2))
  }
  return dir
}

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

test('reads .github/dependency-policy.json unless config names another file', (t) => {
  const dir = workspace({
    '.github/dependency-policy.json': policy,
    'other/policy.json': {
      engines: {...policy.engines, exceptions: {a: {node: '>=24', reason: 'reviewed'}}}
    },
    'package.json': pkg,
    'package-lock.json': lock
  })
  t.after(() => rmSync(dir, {recursive: true}))
  const env = {CHECK: 'engines', STRICT: 'true', GITHUB_WORKSPACE: dir}

  const byDefault = run({...env, CONFIG: '.github/dependency-policy.json'}, dir)
  assert.equal(byDefault.failed, true)
  assert.match(byDefault.log, /^::error file=package-lock.json::a@1.0.0: requires node >=24/m)
  assert.match(byDefault.log, /in .github\/dependency-policy.json:/)

  const other = run({...env, CONFIG: 'other/policy.json'}, dir)
  assert.equal(other.violations, 0)
})

test('the lockfile is read from the working directory, annotated relative to the workspace', (t) => {
  const dir = workspace({
    '.github/dependency-policy.json': policy,
    'packages/app/package.json': pkg,
    'packages/app/package-lock.json': lock
  })
  t.after(() => rmSync(dir, {recursive: true}))
  const result = run(
    {
      CHECK: 'engines',
      STRICT: 'false',
      CONFIG: '.github/dependency-policy.json',
      GITHUB_WORKSPACE: dir
    },
    join(dir, 'packages/app')
  )
  assert.equal(result.failed, false)
  assert.match(result.log, /^::warning file=packages\/app\/package-lock.json::a@1.0.0: /m)
})

test('licenses reads the installed tree through npm query', (t) => {
  const dir = workspace({
    '.github/dependency-policy.json': policy,
    'package.json': pkg,
    'package-lock.json': lock,
    'node_modules/a/package.json': {name: 'a', version: '1.0.0', license: 'GPL-3.0'}
  })
  t.after(() => rmSync(dir, {recursive: true}))
  const result = run(
    {
      CHECK: 'licenses',
      STRICT: 'true',
      CONFIG: '.github/dependency-policy.json',
      GITHUB_WORKSPACE: dir
    },
    dir
  )
  assert.equal(result.failed, true)
  assert.match(result.log, /^::error file=package-lock.json::a@1.0.0: declares "GPL-3.0"/m)
})

test('bad inputs and a missing policy file are errors', (t) => {
  const dir = workspace({'package-lock.json': lock})
  t.after(() => rmSync(dir, {recursive: true}))
  const env = {
    CHECK: 'engines',
    STRICT: 'true',
    CONFIG: '.github/dependency-policy.json',
    GITHUB_WORKSPACE: dir
  }
  assert.throws(() => run({...env, CHECK: 'audit'}, dir), /check must be one of engines, licenses/)
  assert.throws(() => run({...env, STRICT: 'yes'}, dir), /strict must be true or false/)
  assert.throws(() => run(env, dir), /no policy file at .*\.github\/dependency-policy.json/)
})
