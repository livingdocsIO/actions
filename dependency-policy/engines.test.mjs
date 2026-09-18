import {test} from 'node:test'
import assert from 'node:assert/strict'
import {allows, checkEngines, enginesReport, loadSemver} from './engines.mjs'
import {report} from './policy.mjs'

const semver = loadSemver()
const config = '.github/dependency-policy.json'
const linux = {
  engines: {
    platforms: [
      {os: 'linux', cpu: 'x64'},
      {os: 'linux', cpu: 'arm64'}
    ]
  }
}

const lockfile = (packages, node = '>=22.22.0 <23 || >=24.0.0 <25 || >=26.0.0') => ({
  lockfileVersion: 3,
  packages: {'': {name: 'server', engines: {node}}, ...packages}
})

const check = (packages, policy = linux) =>
  checkEngines({lock: lockfile(packages), policy, semver, config})

test('allows mirrors npm os and cpu matching', () => {
  assert.equal(allows(undefined, 'linux'), true)
  assert.equal(allows('linux', 'linux'), true)
  assert.equal(allows(['darwin', 'linux'], 'linux'), true)
  assert.equal(allows(['win32'], 'linux'), false)
  assert.equal(allows(['!win32'], 'linux'), true)
  assert.equal(allows(['!linux'], 'linux'), false)
})

test('a range that leaves a hole inside one of our clauses is a violation', () => {
  const {violations} = check({
    'node_modules/eslint-plugin-jsdoc': {
      version: '64.3.9',
      dev: true,
      engines: {node: '^22.22.2 || >=24.15.0'}
    },
    'node_modules/undici': {version: '8.10.2', engines: {node: '>=22.19.0'}},
    'node_modules/ms': {version: '2.1.3'}
  })
  assert.deepEqual(
    violations.map((v) => [v.name, v.uncovered, v.dev]),
    [['eslint-plugin-jsdoc', '>=22.22.0 <23 || >=24.0.0 <25', true]]
  )
})

test('only packages npm installs on a policy platform are checked', () => {
  const {violations} = check({
    'node_modules/@img/sharp-win32-ia32': {
      version: '0.34.5',
      os: ['win32'],
      cpu: ['ia32'],
      engines: {node: '^20.9.0'}
    },
    'node_modules/@img/sharp-linux-arm64': {
      version: '0.34.5',
      os: ['linux'],
      cpu: ['arm64'],
      engines: {node: '^20.9.0'}
    }
  })
  assert.deepEqual(
    violations.map((v) => v.name),
    ['@img/sharp-linux-arm64']
  )
})

test('nested packages are named after their last node_modules segment', () => {
  const {violations} = check({
    'node_modules/a/node_modules/@scope/b': {version: '1.0.0', engines: {node: '>=99'}}
  })
  assert.equal(violations[0].name, '@scope/b')
})

test('a reviewed exception passes until the package changes its range', () => {
  const policy = {
    engines: {
      ...linux.engines,
      exceptions: {
        'posthog-node': {node: '^20.20.0 || >=22.22.0', reason: 'reviewed'},
        'old-*': {node: '>=99', reason: 'reviewed'}
      }
    }
  }
  const {violations, suggestions} = check(
    {
      'node_modules/posthog-node': {version: '5.52.1', engines: {node: '^20.20.0 || >=22.22.0'}},
      'node_modules/old-tool': {version: '1.0.0', engines: {node: '>=100'}},
      'node_modules/old-other': {version: '1.0.0'}
    },
    policy
  )
  assert.deepEqual(
    violations.map((v) => [v.name, v.message]),
    [
      [
        'old-other',
        `is excepted as ">=99" but now declares no engines range — re-review the exception in ${config}`
      ],
      [
        'old-tool',
        `is excepted as ">=99" but now requires ">=100" — re-review the exception in ${config}`
      ]
    ]
  )
  assert.deepEqual(suggestions.entries, {})
})

test('blocking production findings come with an exception ready to paste', () => {
  const {violations, suggestions} = check({
    'node_modules/undici': {version: '8.10.2', engines: {node: '>=22.19.0 <26'}},
    'node_modules/jsdoc': {version: '1.0.0', dev: true, engines: {node: '>=24.15.0'}}
  })
  const result = report({
    ...enginesReport,
    violations,
    suggestions,
    strict: true,
    config,
    file: 'package-lock.json'
  })

  assert.equal(result.violations, 2)
  assert.equal(result.blocking, 1)
  assert.equal(result.failed, true)
  assert.match(
    result.log,
    /^::error file=package-lock.json::undici@8.10.2: requires node >=22.19.0 <26/m
  )
  assert.match(result.log, /^::warning file=package-lock.json::jsdoc@1.0.0: /m)
  assert.match(
    result.log,
    /add to `engines.exceptions` in .github\/dependency-policy.json:\n {2}"undici": \{\n {4}"node": ">=22.19.0 <26",\n {4}"reason": ""\n {2}\}$/
  )
  assert.match(result.summary, /1 of 2 block the check; the rest are advisory\./)
  assert.match(result.summary, /\| `undici@8.10.2` \| `>=22.19.0 <26` \| `>=26.0.0` \| prod \|/)
  assert.match(
    result.summary,
    /\| `jsdoc@1.0.0` \| `>=24.15.0` \| `>=22.22.0 <23 \\\|\\\| >=24.0.0 <25` \| dev \|/
  )
})

test('devDependencies alone never fail the check', () => {
  const {violations, suggestions} = check({
    'node_modules/jsdoc': {version: '1.0.0', dev: true, engines: {node: '>=24.15.0'}}
  })
  const result = report({
    ...enginesReport,
    violations,
    suggestions,
    strict: true,
    config,
    file: 'package-lock.json'
  })
  assert.equal(result.failed, false)
  assert.equal(result.blocking, 0)
  assert.doesNotMatch(result.log, /add to/)
})

test('a policy or lockfile it cannot check against is an error', () => {
  assert.throws(() => check({}, {engines: {platforms: []}}), /has no `engines.platforms`/)
  assert.throws(
    () => checkEngines({lock: lockfile({}, null), policy: linux, semver, config}),
    /package.json has no `engines.node`/
  )
  assert.throws(
    () =>
      checkEngines({lock: {lockfileVersion: 1, dependencies: {}}, policy: linux, semver, config}),
    /lockfileVersion 2 or newer/
  )
})
