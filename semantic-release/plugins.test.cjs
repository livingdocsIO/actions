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
  for (const file of fs.readdirSync(path.join(__dirname, 'presets')).filter((f) => f.endsWith('.cjs'))) {
    const preset = path.join(__dirname, 'presets', file)
    for (const plugin of require(preset).plugins) {
      const name = Array.isArray(plugin) ? plugin[0] : plugin
      assert.ok(require.resolve(name, {paths: [path.dirname(preset)]}), `${file}: ${name}`)
    }
  }
})

// The image's hook was never called by semantic-release. This runs the real
// CLI in a scratch repository to prove verifyRelease is. A child process,
// because semantic-release writes to process.stdout, which node --test reads.
function releaseDryRun(commitMessage, release = {plugins: ['@semantic-release/commit-analyzer', [require.resolve('./plugins/whitelist.cjs'), releaseBranches]]}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whitelist-'))
  const origin = path.join(dir, 'origin.git')
  const cwd = path.join(dir, 'work')
  const git = (...args) => execFileSync('git', args, {cwd, stdio: 'pipe'})
  fs.mkdirSync(cwd)
  git('init', '-q', '--bare', '-b', 'release-1', origin)
  git('init', '-q', '-b', 'release-1')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  git('commit', '-q', '--allow-empty', '-m', 'fix: first')
  git('tag', 'v1.0.0')
  git('commit', '-q', '--allow-empty', '-m', commitMessage)
  git('remote', 'add', 'origin', origin)
  git('push', '-q', '--tags', 'origin', 'release-1')
  fs.writeFileSync(
    path.join(cwd, '.releaserc.json'),
    JSON.stringify({branches: ['release-1'], repositoryUrl: origin, ...release})
  )
  const cli = require.resolve('semantic-release/bin/semantic-release.js')
  const env = {PATH: process.env.PATH, HOME: process.env.HOME}
  try {
    return {status: 0, output: execFileSync(process.execPath, [cli, '--no-ci', '--dry-run'], {cwd, env, encoding: 'utf8', stdio: 'pipe'})}
  } catch (error) {
    return {status: error.status, output: `${error.stdout}${error.stderr}`}
  }
}

test('semantic-release calls the whitelist and refuses a feature on a release branch', () => {
  const {status, output} = releaseDryRun('feat: new')
  assert.notEqual(status, 0, output)
  assert.match(output, /ERELEASETYPENOTALLOWED/)
})

test('semantic-release releases a fix on a release branch', () => {
  const {status, output} = releaseDryRun('fix: small')
  assert.equal(status, 0, output)
  assert.match(output, /next release version is 1\.0\.1/)
})

// Without a GitHub token the preset's github plugin stops the run, but only
// after semantic-release loaded every plugin the preset names.
test('a repository config extends the presets by the image package name', () => {
  const {output} = releaseDryRun('fix: small', {extends: '@livingdocs/semantic-release-presets/github-verify'})
  assert.match(output, /Loaded plugin "verifyRelease" from ".*whitelist\.cjs"/, output)
  assert.match(output, /Loaded plugin "prepare" from ".*build-info\.cjs"/, output)
})
