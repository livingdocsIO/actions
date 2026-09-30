const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {execFileSync} = require('node:child_process')

const whitelist = require('./plugins/whitelist.cjs')
const buildInfo = require('./plugins/build-info.cjs')
const prepack = require('./plugins/prepack.cjs')

const releaseBranches = {whitelist: [{baseBranch: '^release-', types: ['patch']}]}
const verify = (branch, type) =>
  whitelist.verifyRelease(releaseBranches, {branch: {name: branch}, nextRelease: {type}})

test('whitelist lets a patch release through on a release branch', async () => {
  await verify('release-2026-09', 'patch')
})

test('whitelist refuses a minor release on a release branch', async () => {
  await assert.rejects(verify('release-2026-09', 'minor'), {
    code: 'ERELEASETYPENOTALLOWED',
    semanticRelease: true
  })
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
  assert.deepEqual(
    {...pkg.ci, date: undefined},
    {isCi: true, commit: 'abc', branch: 'main', date: undefined}
  )
  assert.ok(!Number.isNaN(Date.parse(pkg.ci.date)))
})

function prepackFixture(scripts) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prepack-'))
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({name: 'x', version: '2.1.0', scripts})
  )
  return cwd
}

const releaseEnv = {
  ...process.env,
  npm_config_ignore_scripts: 'true',
  GH_TOKEN: 'secret',
  GIT_CREDENTIALS: 'x-access-token:secret',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret'
}
const logger = {log() {}}

test('prepack runs the prepack script alone, on the new version, without credentials', async () => {
  const cwd = prepackFixture({
    preprepack: 'touch ran-preprepack',
    prepack:
      "node -e \"const p = require('./package.json'); require('fs').writeFileSync('out.json', JSON.stringify({version: p.version, env: process.env}))\"",
    postprepack: 'touch ran-postprepack',
    prepare: 'touch ran-prepare'
  })
  await prepack.prepare({}, {cwd, env: releaseEnv, logger})
  const out = JSON.parse(fs.readFileSync(path.join(cwd, 'out.json'), 'utf8'))
  assert.equal(out.version, '2.1.0')
  for (const key of ['GH_TOKEN', 'GIT_CREDENTIALS', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'])
    assert.equal(out.env[key], undefined, key)
  assert.deepEqual(
    fs.readdirSync(cwd).filter((f) => f.startsWith('ran-')),
    []
  )
})

test('prepack does nothing without a prepack script and fails with the script', async () => {
  await prepack.prepare({}, {cwd: prepackFixture({prepare: 'exit 1'}), env: releaseEnv, logger})
  await assert.rejects(
    prepack.prepare({}, {cwd: prepackFixture({prepack: 'exit 3'}), env: releaseEnv, logger}),
    {
      code: 'EPREPACK',
      semanticRelease: true,
      message: /exit code 3/
    }
  )
})

test('every preset names only plugins its install resolves', () => {
  for (const file of fs
    .readdirSync(path.join(__dirname, 'presets'))
    .filter((f) => f.endsWith('.cjs'))) {
    const preset = path.join(__dirname, 'presets', file)
    for (const plugin of require(preset).plugins) {
      const name = Array.isArray(plugin) ? plugin[0] : plugin
      assert.ok(require.resolve(name, {paths: [path.dirname(preset)]}), `${file}: ${name}`)
    }
  }
})

// A child process, because semantic-release writes to process.stdout, which node --test reads.
function releaseDryRun(
  commitMessage,
  release = {
    plugins: [
      '@semantic-release/commit-analyzer',
      [require.resolve('./plugins/whitelist.cjs'), releaseBranches]
    ]
  }
) {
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
    return {
      status: 0,
      output: execFileSync(process.execPath, [cli, '--no-ci', '--dry-run'], {
        cwd,
        env,
        encoding: 'utf8',
        stdio: 'pipe'
      })
    }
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
  const {output} = releaseDryRun('fix: small', {
    extends: '@livingdocs/semantic-release-presets/github-verify'
  })
  assert.match(output, /Loaded plugin "verifyRelease" from ".*whitelist\.cjs"/, output)
  assert.match(output, /Loaded plugin "prepare" from ".*build-info\.cjs"/, output)
})
