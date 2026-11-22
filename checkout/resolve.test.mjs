import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const resolveSh = join(dirname(fileURLToPath(import.meta.url)), 'resolve.sh')
const realGit = execFileSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).trim()
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
const git = (dir, ...args) =>
  execFileSync(realGit, ['-C', dir, ...args], {env: gitEnv, encoding: 'utf8'}).trim()

// GitHub's repository with two commits on main, a feature branch and a tag on the first; the
// host's mirror of it; the workspace the runner's pre-job hook seeds from that mirror: a
// --no-checkout clone, origin GitHub's URL, HEAD detached at the job's commit.
function fixture({seedHolds = true} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'checkout-test.'))
  const origin = join(root, 'origin')
  execFileSync(realGit, ['init', '-q', '-b', 'main', origin], {env: gitEnv})
  writeFileSync(join(origin, 'file'), 'one\n')
  git(origin, 'add', 'file')
  git(origin, 'commit', '-q', '-m', 'one')
  git(origin, 'tag', 'v1')
  git(origin, 'branch', 'feature')
  const first = git(origin, 'rev-parse', 'HEAD')
  const mirror = join(root, 'mirror.git')
  const later = () => {
    writeFileSync(join(origin, 'file'), 'two\n')
    git(origin, 'commit', '-q', '-am', 'two')
    return git(origin, 'rev-parse', 'HEAD')
  }
  let sha
  if (seedHolds) {
    sha = later()
    execFileSync(realGit, ['clone', '-q', '--bare', origin, mirror], {env: gitEnv})
  } else {
    execFileSync(realGit, ['clone', '-q', '--bare', origin, mirror], {env: gitEnv})
    sha = later()
  }
  const ws = join(root, 'ws')
  execFileSync(realGit, ['clone', '-q', '--no-checkout', mirror, ws], {env: gitEnv})
  git(ws, 'remote', 'set-url', 'origin', 'https://github.com/acme/app')
  git(ws, 'update-ref', '--no-deref', 'HEAD', git(ws, 'rev-parse', 'refs/remotes/origin/main'))

  // git as resolve.sh runs it, each command logged.
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> "${root}/git.log"\nexec "${realGit}" "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  mkdirSync(join(root, 'temp'))
  return {root, origin, ws, sha, first}
}

function resolve(f, inputs = {}, env = {}) {
  const output = join(f.root, `output-${Math.random().toString(36).slice(2)}`)
  writeFileSync(output, '')
  const run = spawnSync('bash', [resolveSh], {
    encoding: 'utf8',
    env: {
      ...gitEnv,
      PATH: `${join(f.root, 'bin')}:${process.env.PATH}`,
      HOME: f.root,
      RUNNER_TEMP: join(f.root, 'temp'),
      GHA_JOB_STATE_DIR: join(f.root, 'state'),
      GITHUB_OUTPUT: output,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_WORKSPACE: f.ws,
      GITHUB_SHA: f.sha,
      GITHUB_REF: 'refs/heads/main',
      REPOSITORY: 'acme/app',
      REF: '',
      REF_PREFERENCE: '',
      TOKEN: 'ghs_job_token',
      OWN_TOKEN: 'true',
      DEST: '',
      PERMISSIONS: '',
      REQUIRED: 'true',
      CLEAN: 'false',
      FETCH_DEPTH: '0',
      PERSIST_CREDENTIALS: 'false',
      SUBMODULES: 'false',
      LFS: 'false',
      ...inputs,
      ...env
    }
  })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(/=(.*)/s).slice(0, 2))
  )
  const log = existsSync(join(f.root, 'git.log')) ? readFileSync(join(f.root, 'git.log'), 'utf8') : ''
  return {outputs, stdout: run.stdout, log}
}

const detached = (ws) => spawnSync(realGit, ['-C', ws, 'symbolic-ref', '-q', 'HEAD'], {env: gitEnv}).status === 1
const localBranches = (ws) => git(ws, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')

test('a push: the seed is checked out on its branch at the job commit, and nothing is fetched', () => {
  const f = fixture()
  const {outputs, stdout, log} = resolve(f)
  assert.equal(outputs.seeded, 'true')
  assert.equal(outputs.ref, '')
  assert.match(stdout, /without fetching/)
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), f.sha)
  assert.equal(git(f.ws, 'symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(git(f.ws, 'rev-parse', 'refs/remotes/origin/main'), f.sha)
  assert.equal(git(f.ws, 'rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main')
  assert.equal(readFileSync(join(f.ws, 'file'), 'utf8'), 'two\n')
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
  assert.equal(git(f.ws, 'rev-parse', 'v1^{commit}'), f.first, 'tags are there, as fetch-depth 0 fetches them')
  assert.doesNotMatch(log, /\b(fetch|ls-remote|clone|pull)\b/)
  assert.doesNotMatch(readFileSync(join(f.ws, '.git/config'), 'utf8'), /extraheader/)
})

test('a branch other than the default one is the only local branch left', () => {
  const f = fixture()
  git(f.ws, 'update-ref', 'refs/remotes/origin/feature', f.first)
  const {outputs} = resolve(f, {}, {GITHUB_SHA: f.first, GITHUB_REF: 'refs/heads/feature'})
  assert.equal(outputs.seeded, 'true')
  assert.equal(git(f.ws, 'symbolic-ref', 'HEAD'), 'refs/heads/feature')
  assert.equal(localBranches(f.ws), 'feature')
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), f.first)
})

test('a seed without the job commit is left to actions/checkout', () => {
  const f = fixture({seedHolds: false})
  const before = git(f.ws, 'rev-parse', 'HEAD')
  const {outputs} = resolve(f)
  assert.equal(outputs.seeded, 'false')
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), before)
})

test('inputs only actions/checkout serves are left to it, the workspace untouched', () => {
  const cases = [
    [{FETCH_DEPTH: '1'}, 'a shallow clone'],
    [{SUBMODULES: 'true'}, 'submodules'],
    [{LFS: 'true'}, 'LFS'],
    [{DEST: 'sub'}, 'a path'],
    [{REF: 'feature'}, 'another branch'],
    [{REF: 'main'}, 'a branch by name, whose tip GitHub may have moved'],
    [{REF: 'v1'}, 'a tag by name'],
    [{REPOSITORY: 'acme/other'}, 'another repository']
  ]
  for (const [inputs, what] of cases) {
    const f = fixture()
    const before = git(f.ws, 'rev-parse', 'HEAD')
    const {outputs} = resolve(f, inputs, {})
    assert.equal(outputs.seeded, 'false', what)
    assert.equal(git(f.ws, 'rev-parse', 'HEAD'), before, what)
    assert.ok(detached(f.ws), what)
  }
})

test('a workspace that is not the seed of this repository is left to actions/checkout', () => {
  const f = fixture()
  git(f.ws, 'remote', 'set-url', 'origin', 'https://github.com/acme/elsewhere')
  assert.equal(resolve(f).outputs.seeded, 'false')
  const g = fixture()
  execFileSync('rm', ['-rf', join(g.ws, '.git')])
  assert.equal(resolve(g).outputs.seeded, 'false')
})

test('ref given as the job commit or as its GITHUB_REF is the default', () => {
  const f = fixture()
  assert.equal(resolve(f, {REF: f.sha}).outputs.seeded, 'true')
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), f.sha)
  assert.ok(detached(f.ws), 'a commit is checked out detached')
  const g = fixture()
  assert.equal(resolve(g, {REF: 'refs/heads/main'}).outputs.seeded, 'true')
  assert.equal(git(g.ws, 'symbolic-ref', 'HEAD'), 'refs/heads/main')
})

test('a pull request: detached at the merge commit, kept under refs/remotes/pull', () => {
  const f = fixture()
  const tree = git(f.ws, 'rev-parse', `${f.sha}^{tree}`)
  const merge = execFileSync(realGit, ['-C', f.ws, 'commit-tree', tree, '-p', f.sha, '-p', f.first, '-m', 'merge'], {
    env: gitEnv,
    encoding: 'utf8'
  }).trim()
  const {outputs} = resolve(f, {}, {GITHUB_SHA: merge, GITHUB_REF: 'refs/pull/7/merge'})
  assert.equal(outputs.seeded, 'true')
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), merge)
  assert.equal(git(f.ws, 'rev-parse', 'refs/remotes/pull/7/merge'), merge)
  assert.ok(detached(f.ws))
})

test('a tag push: detached at the tag; a tag the seed holds on another commit is left to actions/checkout', () => {
  const f = fixture()
  assert.equal(resolve(f, {}, {GITHUB_SHA: f.first, GITHUB_REF: 'refs/tags/v1'}).outputs.seeded, 'true')
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), f.first)
  assert.ok(detached(f.ws))
  const g = fixture()
  assert.equal(resolve(g, {}, {GITHUB_REF: 'refs/tags/v1'}).outputs.seeded, 'false')
})

test('persist-credentials keeps the token in the clone config, never in argv', () => {
  const f = fixture()
  const {outputs, stdout, log} = resolve(f, {PERSIST_CREDENTIALS: 'true'})
  assert.equal(outputs.seeded, 'true')
  const basic = Buffer.from('x-access-token:ghs_job_token').toString('base64')
  assert.equal(git(f.ws, 'config', '--get', 'http.https://github.com/.extraheader'), `Authorization: Basic ${basic}`)
  assert.match(stdout, /::add-mask::ghs_job_token/)
  assert.ok(!log.includes('ghs_job_token') && !log.includes(basic), log)
})

test('clean removes what earlier steps left in the workspace, and is off by default', () => {
  const f = fixture()
  writeFileSync(join(f.ws, 'left-behind'), 'x')
  resolve(f)
  assert.ok(existsSync(join(f.ws, 'left-behind')))
  const g = fixture()
  writeFileSync(join(g.ws, 'left-behind'), 'x')
  assert.equal(resolve(g, {CLEAN: 'true'}).outputs.seeded, 'true')
  assert.ok(!existsSync(join(g.ws, 'left-behind')))
  assert.equal(readFileSync(join(g.ws, 'file'), 'utf8'), 'two\n')
})
