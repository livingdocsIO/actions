import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {isReleaseBranch, loadAnalyzer, nextVersion, readHistory, verdict} from './check.mjs'

const analyze = await loadAnalyzer()

test('isReleaseBranch matches the release branch patterns', () => {
  assert.equal(isReleaseBranch('release-2018-09'), true)
  assert.equal(isReleaseBranch('release-2018-09-24'), true)
  assert.equal(isReleaseBranch('release-2018-09-xx'), true)
  assert.equal(isReleaseBranch('release-2024-kw24'), true)
  assert.equal(isReleaseBranch('release-v45.2.x'), true)
  assert.equal(isReleaseBranch('release-45.2.x'), true)

  assert.equal(isReleaseBranch('main'), false)
  assert.equal(isReleaseBranch('release'), false)
  assert.equal(isReleaseBranch(''), false)
  assert.equal(isReleaseBranch(undefined), false)
})

test('the analyzer classifies commits like the release does', async () => {
  assert.equal(await analyze(['fix: a bug']), 'patch')
  assert.equal(await analyze(['perf: faster']), 'patch')
  assert.equal(await analyze(['chore(deps): bump x']), null)
  assert.equal(await analyze(['feat: new thing']), 'minor')
  assert.equal(await analyze(['fix: x\n\nBREAKING CHANGE: nope']), 'major')
  assert.equal(await analyze(['just a random commit']), null)
  assert.equal(await analyze(['fix: a', 'feat: b']), 'minor')
})

test('nextVersion bumps the last release', () => {
  assert.equal(nextVersion('34.3.2', 'patch'), '34.3.3')
  assert.equal(nextVersion('34.3.2', 'minor'), '34.4.0')
  assert.equal(nextVersion('34.3.2', 'major'), '35.0.0')
  assert.equal(nextVersion('34.3.2', null), null)
  assert.equal(nextVersion(null, 'minor'), '1.0.0')
})

test('verdict names the next version outside a release branch', async () => {
  const result = await verdict({analyze, baseRef: 'main', lastVersion: '34.3.2', messages: ['feat: x', 'fix: y']})
  assert.equal(result.conclusion, 'success')
  assert.equal(result.title, 'v34.4.0 (minor release)')
  assert.equal(result.version, 'v34.4.0')
  assert.match(result.summary, /2 commit\(s\) since `v34.3.2` make a `minor` release: `v34.4.0`/)

  const none = await verdict({analyze, baseRef: 'main', lastVersion: '34.3.2', messages: ['chore: x']})
  assert.equal(none.title, 'no release')
  assert.equal(none.version, '')
})

test('verdict allows only a patch release or none on a release branch', async () => {
  const base = {analyze, baseRef: 'release-2026-09', lastVersion: '34.2.4'}
  assert.equal((await verdict({...base, messages: ['fix: a', 'chore: b']})).title, 'v34.2.5 (patch release)')
  assert.equal((await verdict({...base, messages: ['chore: a', 'docs: b']})).conclusion, 'success')

  const result = await verdict({...base, messages: ['fix: a', 'feat(x): b\n\nbody']})
  assert.equal(result.conclusion, 'failure')
  assert.equal(result.title, 'minor release v34.3.0 not allowed on release-2026-09')
  assert.match(result.summary, /^- \[minor\] feat\(x\): b$/m)
  assert.doesNotMatch(result.summary, /\] fix: a/)
})

test('readHistory reads the commits since the last tag merged into the base', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'semantic-release-check-'))
  const git = (...args) => execFileSync('git', args, {cwd, encoding: 'utf8'})
  const commit = (message) => git('commit', '-q', '--allow-empty', '-m', message)
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'test')
    commit('feat: first')
    git('tag', 'v1.0.0')
    commit('fix: released')
    git('tag', 'v1.0.1')
    commit('chore: unreleased on main')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('switch', '-q', '-c', 'topic')
    commit('feat: from the pull request')
    git('tag', 'v9.0.0')

    assert.deepEqual(readHistory({cwd, baseRef: 'main', tagPrefix: 'v'}), {
      lastVersion: '1.0.1',
      messages: ['feat: from the pull request', 'chore: unreleased on main']
    })
  } finally {
    rmSync(cwd, {recursive: true, force: true})
  }
})
