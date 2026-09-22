const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {execFileSync} = require('node:child_process')

const whitelist = require('./plugins/whitelist.cjs')
const buildInfo = require('./plugins/build-info.cjs')

const releaseBranches = {whitelist: [{baseBranch: '^release-', types: ['patch']}]}
const verify = (branch, type) => whitelist.verifyRelease(releaseBranches, {branch: {name: branch}, nextRelease: {type}})

test('whitelist lets a patch release through on a release branch', async () => {
  await verify('release-2026-09', 'patch')
})

test('whitelist refuses a minor release on a release branch', async () => {
  await assert.rejects(verify('release-2026-09', 'minor'), {code: 'ERELEASETYPENOTALLOWED', semanticRelease: true})
})

test('whitelist ignores branches the pattern does not match', async () => {
  await verify('main', 'major')
})

test('whitelist does nothing without a next release', async () => {
  await whitelist.verifyRelease(releaseBranches, {branch: {name: 'release-1'}})
})

test('build-info writes the CI run into package.json', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'build-info-'))
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({name: 'x', version: '1.0.0'}))
  await buildInfo.prepare({}, {cwd, envCi: {isCi: true, commit: 'abc', branch: 'main'}})
  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '1.0.0')
  assert.deepEqual({...pkg.ci, date: undefined}, {isCi: true, commit: 'abc', branch: 'main', date: undefined})
  assert.ok(!Number.isNaN(Date.parse(pkg.ci.date)))
})

test('every preset names only plugins its install resolves', () => {
  for (const file of fs.readdirSync(path.join(__dirname, 'presets'))) {
    const preset = path.join(__dirname, 'presets', file)
    for (const plugin of require(preset).plugins) {
      const name = Array.isArray(plugin) ? plugin[0] : plugin
      assert.ok(require.resolve(name, {paths: [path.dirname(preset)]}), `${file}: ${name}`)
    }
  }
})

// The image's hook was never called by semantic-release. This runs the real
// thing in a scratch repository to prove verifyRelease is.
function scratchRepo(commitMessage) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whitelist-'))
  const git = (...args) => execFileSync('git', args, {cwd: dir, stdio: 'pipe'})
  git('init', '--bare', '-q', 'origin.git')
  fs.mkdirSync(path.join(dir, 'work'))
  const work = (...args) => execFileSync('git', args, {cwd: path.join(dir, 'work'), stdio: 'pipe'})
  work('init', '-q', '-b', 'release-1')
  work('config', 'user.email', 'test@example.com')
  work('config', 'user.name', 'test')
  work('commit', '-q', '--allow-empty', '-m', 'fix: first')
  work('tag', 'v1.0.0')
  work('commit', '-q', '--allow-empty', '-m', commitMessage)
  work('remote', 'add', 'origin', path.join(dir, 'origin.git'))
  work('push', '-q', '--tags', 'origin', 'release-1')
  return path.join(dir, 'work')
}

async function release(cwd) {
  const {default: semanticRelease} = await import('semantic-release')
  const {Writable} = require('node:stream')
  const sink = new Writable({write: (chunk, encoding, done) => done()})
  const env = {PATH: process.env.PATH, HOME: process.env.HOME}
  return semanticRelease(
    {
      ci: false,
      dryRun: true,
      branches: ['release-1'],
      repositoryUrl: path.join(cwd, '..', 'origin.git'),
      plugins: ['@semantic-release/commit-analyzer', [require.resolve('./plugins/whitelist.cjs'), releaseBranches]]
    },
    {cwd, env, stdout: sink, stderr: sink}
  )
}

test('semantic-release calls the whitelist and refuses a feature on a release branch', async () => {
  await assert.rejects(release(scratchRepo('feat: new')), {code: 'ERELEASETYPENOTALLOWED'})
})

test('semantic-release releases a fix on a release branch', async () => {
  const result = await release(scratchRepo('fix: small'))
  assert.equal(result.nextRelease.version, '1.0.1')
})
