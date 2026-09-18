import {test} from 'node:test'
import assert from 'node:assert/strict'
import {checkLicenses, declaredLicense, isAllowed, licensesReport} from './licenses.mjs'
import {report} from './policy.mjs'

const config = '.github/dependency-policy.json'
const allow = ['MIT', 'Apache-2.0', 'BSD-3-Clause']

test('isAllowed resolves SPDX expressions against the allowlist', () => {
  assert.equal(isAllowed('MIT', allow), true)
  assert.equal(isAllowed('(MIT OR GPL-3.0)', allow), true)
  assert.equal(isAllowed('MIT AND GPL-3.0', allow), false)
  assert.equal(isAllowed('(MIT AND Apache-2.0)', allow), true)
  assert.equal(isAllowed('Apache-2.0 WITH LLVM-exception', allow), true)
  assert.equal(isAllowed('GPL-3.0', allow), false)
  assert.equal(isAllowed(null, allow), false)
})

test('declaredLicense reads every shape package.json has used', () => {
  assert.equal(declaredLicense({license: 'MIT'}), 'MIT')
  assert.equal(declaredLicense({license: {type: 'MIT', url: 'x'}}), 'MIT')
  assert.equal(
    declaredLicense({licenses: [{type: 'MIT'}, {type: 'Apache-2.0'}]}),
    'MIT OR Apache-2.0'
  )
  assert.equal(declaredLicense({licenses: ['MIT']}), 'MIT')
  assert.equal(declaredLicense({}), null)
})

test('licenses outside the allowlist and stale exceptions are violations', () => {
  const policy = {
    licenses: {
      allow,
      exceptions: {
        '@img/sharp-libvips-*': {license: 'LGPL-3.0-or-later', reason: 'reviewed'},
        precond: {license: null, reason: 'reviewed'},
        exifreader: {license: 'MPL-2.0', reason: 'reviewed'}
      }
    }
  }
  const tree = [
    {name: 'server', location: ''},
    {
      name: '@livingdocs/framework',
      location: 'node_modules/@livingdocs/framework',
      license: 'UNLICENSED'
    },
    {name: 'ms', location: 'node_modules/ms', version: '2.1.3', license: 'MIT'},
    {
      name: '@img/sharp-libvips-linux-x64',
      location: 'x',
      version: '1.2.4',
      license: 'LGPL-3.0-or-later'
    },
    {name: 'precond', location: 'node_modules/precond', version: '0.2.3'},
    {name: 'exifreader', location: 'node_modules/exifreader', version: '4.0.0', license: 'GPL-3.0'},
    {
      name: 'eslint-gpl',
      location: 'node_modules/eslint-gpl',
      version: '1.0.0',
      license: 'GPL-2.0',
      dev: true
    },
    {name: 'nolicense', location: 'node_modules/nolicense', version: '1.0.0'}
  ]
  const {violations} = checkLicenses({tree, policy, config})
  assert.deepEqual(
    violations.map((v) => [v.name, v.message]),
    [
      [
        'exifreader',
        `is excepted as "MPL-2.0" but now declares "GPL-3.0" — re-review the exception in ${config}`
      ],
      ['nolicense', 'declares no license'],
      ['eslint-gpl', 'declares "GPL-2.0", which is not on the allowlist']
    ]
  )

  const result = report({
    ...licensesReport,
    violations,
    strict: true,
    config,
    file: 'package-lock.json'
  })
  assert.equal(result.blocking, 3)
  assert.equal(result.failed, true)
  assert.match(result.summary, /This check is blocking\./)
  assert.match(result.summary, /\| `nolicense@1.0.0` \| `none` \| prod \|/)
})

test('without strict, findings are warnings and do not fail', () => {
  const tree = [{name: 'gpl', location: 'node_modules/gpl', version: '1.0.0', license: 'GPL-3.0'}]
  const {violations} = checkLicenses({tree, policy: {licenses: {allow}}, config})
  const result = report({
    ...licensesReport,
    violations,
    strict: false,
    config,
    file: 'package-lock.json'
  })
  assert.equal(result.failed, false)
  assert.equal(result.blocking, 1)
  assert.match(result.log, /^::warning file=package-lock.json::gpl@1.0.0: /m)
  assert.match(result.summary, /advisory and does not fail the build/)
})

test('a root with dependencies and nothing installed is an error', () => {
  const policy = {licenses: {allow}}
  const declared = [{name: 'app', location: '', dependencies: {a: '1.0.0'}}]
  assert.throws(() => checkLicenses({tree: declared, policy, config}), /run `npm ci`/)
  const none = [{name: 'app', location: ''}]
  assert.deepEqual(checkLicenses({tree: none, policy, config}).violations, [])
})

test('a policy without an allowlist is an error', () => {
  assert.throws(() => checkLicenses({tree: [], policy: {}, config}), /has no `licenses.allow`/)
})
