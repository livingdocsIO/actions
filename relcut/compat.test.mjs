import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {atLeast, fromRelease, githubToken, patchConstraint} from './compat.mjs'

const SERVER_MAIN = {
  extends: '@livingdocs/semantic-release-presets/npm-github-verify',
  branches: [{name: 'main', channel: 'unstable'}]
}

test('no release key leaves everything to the inputs', () => {
  assert.deepEqual(fromRelease(undefined, 'main'), {settings: {}, patchOnly: false})
})

test('the server, editor and framework config on main', () => {
  assert.deepEqual(fromRelease(SERVER_MAIN, 'main'), {
    settings: {BRANCHES: 'main', NPM_TAG: 'unstable', PUBLISH: 'npm'},
    patchOnly: true
  })
})

test('a release branch takes its channel as dist-tag', () => {
  const release = {...SERVER_MAIN, branches: [{name: 'release-2026-09', channel: 'release-2026-09'}]}
  assert.deepEqual(fromRelease(release, 'release-2026-09').settings, {
    BRANCHES: 'release-2026-09',
    NPM_TAG: 'release-2026-09',
    PUBLISH: 'npm'
  })
})

test('a channel of another branch sets no dist-tag', () => {
  assert.equal(fromRelease(SERVER_MAIN, 'feature').settings.NPM_TAG, undefined)
})

test('github presets and npmPublish false publish no npm', () => {
  const github = fromRelease({extends: '@livingdocs/semantic-release-presets/github', branches: ['main']}, 'main')
  assert.deepEqual(github, {settings: {BRANCHES: 'main'}, patchOnly: false})
  const off = fromRelease({...SERVER_MAIN, npmPublish: false}, 'main')
  assert.equal(off.settings.PUBLISH, undefined)
  assert.equal(off.patchOnly, true)
})

test('tagFormat becomes the tag prefix', () => {
  assert.equal(fromRelease({tagFormat: 'v${version}'}).settings.TAG_PREFIX, 'v')
  assert.equal(fromRelease({tagFormat: '${version}'}).settings.TAG_PREFIX, '')
  assert.throws(() => fromRelease({tagFormat: '${version}-x'}), /must be a prefix/)
})

test('refuses what relcut cannot do', () => {
  assert.throws(() => fromRelease({extends: 'semantic-release-npm-github-publish'}), /none of our presets/)
  assert.throws(() => fromRelease({plugins: []}), /release.plugins is not supported/)
  assert.throws(() => fromRelease({branches: [{name: 'beta', prerelease: true}]}), /no prereleases/)
  assert.throws(() => fromRelease([]), /must be an object/)
})

function repo(tags) {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-compat.'))
  const git = (...args) => spawnSync('git', ['-C', dir, ...args], {encoding: 'utf8'})
  git('init', '-q')
  for (const tag of tags) {
    writeFileSync(join(dir, 'file'), tag)
    git('add', 'file')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `fix: ${tag}`)
    git('tag', tag)
  }
  return dir
}

test('patchConstraint is the newest tag on HEAD as major.minor', () => {
  assert.equal(patchConstraint({cwd: repo(['v312.0.15', 'v312.0.16'])}), '312.0')
  assert.equal(patchConstraint({cwd: repo(['release-1.2.3'])}), '')
  assert.equal(patchConstraint({cwd: repo(['x1.2.3']), tagPrefix: 'x'}), '1.2')
  assert.equal(patchConstraint({cwd: repo([])}), '')
})

test('atLeast compares versions numerically', () => {
  assert.equal(atLeast('11.5.1', '11.5.1'), true)
  assert.equal(atLeast('11.10.0', '11.5.1'), true)
  assert.equal(atLeast('10.9.3', '11.5.1'), false)
  assert.equal(atLeast('v24.10.0', '24.10.0'), true)
})

test('githubToken prefers the input, then the runner, then parked files, then the job token', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'relcut-state.'))
  const base = {jobToken: 'job', stateDir, repository: 'livingdocsIO/Server', ghaToken: () => ''}
  assert.equal(githubToken({...base, token: 'given'}), 'given')
  assert.equal(githubToken({...base, ghaToken: (name) => (name === 'server' ? 'runner' : '')}), 'runner')
  assert.equal(githubToken(base), 'job')
  writeFileSync(join(stateDir, 'app-token'), 'parked\n')
  assert.equal(githubToken(base), 'parked')
})
