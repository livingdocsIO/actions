import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {
  atLeast,
  canRelease,
  configFiles,
  dryRunArgs,
  githubToken,
  localBins,
  releasePlan
} from './release.mjs'

test('atLeast compares versions numerically', () => {
  assert.ok(atLeast('24.10.0', '24.10.0'))
  assert.ok(atLeast('24.10.1', '24.9.9'))
  assert.ok(!atLeast('11.4.12', '11.5.1'))
  assert.ok(atLeast('26.0.0', '24.10.0'))
})

test('canRelease takes node ^22.14.0 || >=24.10.0 with npm >= 11.5.1', () => {
  assert.ok(canRelease('v24.21.0', '11.6.0'))
  assert.ok(canRelease('v22.14.0', '11.5.1'))
  assert.ok(!canRelease('v22.13.9', '11.6.0'))
  assert.ok(!canRelease('v24.9.0', '11.6.0'))
  assert.ok(!canRelease('v23.11.0', '11.6.0'))
  assert.ok(!canRelease('v22.30.0', '10.9.2'))
})

test('dryRunArgs takes true or false', () => {
  assert.deepEqual(dryRunArgs('true'), ['--dry-run'])
  assert.deepEqual(dryRunArgs('false'), [])
  assert.throws(() => dryRunArgs('yes'), /dry-run must be true or false/)
})

test('releasePlan takes the release extends, else the preset input', () => {
  const own = {
    extends: '@livingdocs/semantic-release-presets/github',
    branches: ['main'],
    npmPublish: false
  }
  assert.deepEqual(releasePlan(own, ''), {warnings: []})
  assert.deepEqual(releasePlan(own, 'npm-github'), {
    warnings: [
      'preset npm-github ignored, package.json release extends @livingdocs/semantic-release-presets/github'
    ]
  })
  assert.deepEqual(releasePlan({branches: ['main'], tagFormat: 'v${version}'}, 'npm-github'), {
    preset: 'npm-github',
    warnings: []
  })
  assert.deepEqual(releasePlan(undefined, 'github'), {preset: 'github', warnings: []})
  assert.throws(() => releasePlan(undefined, ''), /no preset: set the preset input/)
  assert.throws(() => releasePlan(undefined, 'npm'), /unknown preset 'npm'/)
  assert.throws(() => releasePlan([], 'github'), /must be an object/)
})

test('releasePlan says what to write instead of anything that loads code', () => {
  const fails = (release, ...patterns) => {
    for (const pattern of patterns) assert.throws(() => releasePlan(release, 'github'), pattern)
  }
  fails(
    {plugins: ['@semantic-release/github']},
    /release.plugins \["@semantic-release\/github"\]\n  loads plugins, set "extends"/
  )
  fails(
    {verifyRelease: [{path: 'semantic-release-verify-patch'}]},
    /release.verifyRelease .*\n  loads plugins/,
    /presets\/github-verify {6}GitHub release, only patches/
  )
  fails({analyzeCommits: './x.js'}, /release.analyzeCommits "\.\/x\.js"\n  loads plugins/)
  fails(
    {extends: './preset.js'},
    /release.extends "\.\/preset\.js"\n  set "extends" to one of our presets/
  )
  fails(
    {extends: '@livingdocs/semantic-release-presets/../x'},
    /set "extends" to one of our presets/
  )
  fails(
    {branch: 'development'},
    /release.branch "development"\n  was removed in semantic-release 16, write "branches": \["development"\]/
  )
  fails({npmPublish: 'false'}, /release.npmPublish "false"\n  must be true or false/)
  fails({tagFormat: 1}, /release.tagFormat 1\n  must be a string/)
  fails(
    {ci: false},
    /release.ci false\n  is not supported, remove it; release may set extends, branches, tagFormat, npmPublish/
  )
  fails({plugins: [], branch: 'x'}, /release.plugins \[\][^]*\nrelease.branch "x"/)
})

test('configFiles finds the config files semantic-release would read', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'semantic-release-test.'))
  writeFileSync(join(cwd, 'package.json'), '{}')
  assert.deepEqual(configFiles(cwd), [])
  mkdirSync(join(cwd, '.config'))
  for (const file of [
    '.releaserc',
    '.releaserc.yml',
    '.config/releaserc.json',
    'release.config.cjs'
  ]) {
    writeFileSync(join(cwd, file), '{}')
  }
  assert.deepEqual(configFiles(cwd), [
    '.releaserc',
    '.config/releaserc.json',
    '.releaserc.yml',
    'release.config.cjs'
  ])
})

test('localBins finds npm and node in node_modules/.bin up to the root', () => {
  const root = mkdtempSync(join(tmpdir(), 'semantic-release-test.'))
  const cwd = join(root, 'packages/a')
  mkdirSync(join(cwd, 'node_modules/.bin'), {recursive: true})
  mkdirSync(join(root, 'node_modules/.bin'), {recursive: true})
  assert.deepEqual(localBins(cwd), [])
  writeFileSync(join(cwd, 'node_modules/.bin/node'), '')
  writeFileSync(join(root, 'node_modules/.bin/npm'), '')
  assert.deepEqual(localBins(cwd), [
    join(cwd, 'node_modules/.bin/node'),
    join(root, 'node_modules/.bin/npm')
  ])
})

test('githubToken prefers the input, then gha-token, then the parked files, then the job token', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'semantic-release-test.'))
  const asked = []
  const fromGhaToken = (name) => (asked.push(name), 'gha')
  const args = {token: '', jobToken: 'job', stateDir, repository: 'livingdocsIO/Livingdocs-Server', ghaToken: () => ''}
  assert.equal(githubToken({...args, ghaToken: fromGhaToken}), 'gha')
  assert.deepEqual(asked, ['livingdocs-server'])
  assert.equal(githubToken({...args, token: 'mine', ghaToken: fromGhaToken}), 'mine')
  assert.equal(githubToken(args), 'job')
  writeFileSync(join(stateDir, 'app-token'), 'app\n')
  assert.equal(githubToken(args), 'app')
  mkdirSync(join(stateDir, 'tokens/github'), {recursive: true})
  writeFileSync(join(stateDir, 'tokens/github/livingdocs-server'), 'runner\n')
  assert.equal(githubToken(args), 'runner')
  assert.equal(githubToken({...args, token: 'mine'}), 'mine')
})
