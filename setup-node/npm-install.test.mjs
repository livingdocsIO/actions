import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {flag, isCredential, lockfile, scriptEnv, storedGitCredentials} from './npm-install.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const SECRET = 'npm_s3cr3t_read_token_value'
const npmNextToNode = existsSync(join(dirname(process.execPath), 'npm'))
const linux = {skip: process.platform !== 'linux' || !npmNextToNode}

test('flag takes true, false or nothing', () => {
  assert.equal(flag('install', ''), false)
  assert.equal(flag('install', 'false'), false)
  assert.equal(flag('install', 'true'), true)
  assert.throws(() => flag('install', 'yes'), /install must be true or false, not 'yes'/)
})

test('scriptEnv empties credentials and drops inputs and runner files', () => {
  const env = scriptEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/runner',
      NPM_TOKEN: SECRET,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'x',
      npm_config__auth: 'x',
      DB_PASSWORD: 'x',
      'INPUT_NPM-TOKEN': SECRET,
      GITHUB_ENV: '/r/env',
      GITHUB_STEP_SUMMARY: '/r/summary'
    },
    ['/node/bin']
  )
  assert.deepEqual(env, {
    PATH: '/node/bin:/usr/bin',
    HOME: '/home/runner',
    NPM_TOKEN: '',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
    npm_config__auth: '',
    DB_PASSWORD: ''
  })
  assert.equal(isCredential('INPUT_NODE-VERSION'), true)
  assert.equal(isCredential('GITHUB_WORKSPACE'), false)
})

test('lockfile prefers npm-shrinkwrap.json and counts dependencies with install scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-node-lock.'))
  assert.throws(() => lockfile(dir), /needs an npm-shrinkwrap.json or package-lock.json/)
  const packages = {'': {hasInstallScript: true}, 'node_modules/a': {hasInstallScript: true}}
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({packages}))
  assert.deepEqual(lockfile(dir), {name: 'package-lock.json', scripted: 1})
  writeFileSync(join(dir, 'npm-shrinkwrap.json'), '{"packages":{}}')
  assert.deepEqual(lockfile(dir), {name: 'npm-shrinkwrap.json', scripted: 0})
})

test('storedGitCredentials names extraheaders, helpers and URLs with a password', () => {
  const dir = mkdtempSync(join(tmpdir(), 'setup-node-git.'))
  const git = (...args) => spawnSync('git', args, {cwd: dir, encoding: 'utf8'})
  git('init', '-q')
  assert.deepEqual(storedGitCredentials(dir), [])
  git('config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
  git('config', 'credential.helper', 'store')
  git('config', 'remote.origin.url', 'https://x-access-token:abc@github.com/o/r')
  git('config', 'remote.mirror.url', 'https://user@github.com/o/r')
  assert.deepEqual(storedGitCredentials(dir), [
    'http.https://github.com/.extraheader',
    'credential.helper',
    'remote.origin.url'
  ])
})

// Each script walks up its ancestors and reads their environment, as a hostile
// dependency would.
const probe = `
const fs = require('fs')
const secret = fs.readFileSync(process.argv[2], 'utf8')
const seen = []
let pid = process.pid
while (pid > 1) {
  try { if (fs.readFileSync('/proc/' + pid + '/environ', 'latin1').includes(secret)) seen.push(pid) } catch {}
  pid = Number(fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ')[1])
}
fs.appendFileSync(process.argv[3], JSON.stringify({script: process.argv[4], seen, NPM_TOKEN: process.env.NPM_TOKEN, GITHUB_ENV: process.env.GITHUB_ENV ?? null}) + '\\n')
`

function fixture(rootScripts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'setup-node-ci.'))
  const report = join(dir, 'report.jsonl')
  const run = (name) => `node ${join(dir, 'probe.cjs')} ${join(dir, 'secret')} ${report} ${name}`
  writeFileSync(join(dir, 'probe.cjs'), probe)
  writeFileSync(join(dir, 'secret'), SECRET)
  const ws = join(dir, 'ws')
  mkdirSync(join(ws, 'dep'), {recursive: true})
  writeFileSync(
    join(ws, 'dep', 'package.json'),
    JSON.stringify({
      name: 'dep',
      version: '1.0.0',
      scripts: {postinstall: run('dep-postinstall')}
    })
  )
  writeFileSync(
    join(ws, 'package.json'),
    JSON.stringify({
      name: 'root',
      version: '1.0.0',
      dependencies: {dep: 'file:./dep'},
      scripts: {postinstall: run('root-postinstall'), prepare: run('root-prepare'), ...rootScripts}
    })
  )
  writeFileSync(join(ws, '.npmrc'), '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n')
  const lock = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], {
    cwd: ws,
    env: {...process.env, NPM_TOKEN: ''},
    encoding: 'utf8'
  })
  assert.equal(lock.status, 0, lock.stderr)
  spawnSync('git', ['init', '-q'], {cwd: ws})
  const runnerFile = join(dir, 'github_env')
  writeFileSync(runnerFile, 'KEPT=1\n')
  return {dir, ws, report, runnerFile}
}

// The action runs in a process of its own whose starting environment holds the
// token, the way the runner starts it.
function runAction({ws, dir, runnerFile}, inputs = {}) {
  const script = `
import {npmInstall} from ${JSON.stringify(join(here, 'npm-install.mjs'))}
import {dirname} from 'node:path'
try {
  await npmInstall({bins: [dirname(process.execPath)], token: process.env['INPUT_NPM-TOKEN'], ignoreScripts: process.env['INPUT_IGNORE-SCRIPTS'] === 'true'})
} catch (err) { console.log('FAILED ' + err.message); process.exit(1) }
`
  writeFileSync(join(dir, 'run.mjs'), script)
  return spawnSync(process.execPath, [join(dir, 'run.mjs')], {
    cwd: ws,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GITHUB_WORKSPACE: ws,
      RUNNER_TEMP: dir,
      GITHUB_ENV: runnerFile,
      'INPUT_NPM-TOKEN': SECRET,
      ACTIONS_RUNTIME_TOKEN: SECRET,
      ...inputs
    }
  })
}

const reports = (file) =>
  existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : []

test('install runs every install script without any credential in reach', linux, () => {
  const f = fixture()
  const run = runAction(f)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /npm ci --ignore-scripts, from package-lock.json, with the read token/)
  const ran = reports(f.report)
  assert.deepEqual(ran.map((r) => r.script).sort(), [
    'dep-postinstall',
    'root-postinstall',
    'root-prepare'
  ])
  for (const r of ran) {
    assert.deepEqual(r.seen, [], `${r.script} read the token from an ancestor's environ`)
    assert.ok(!r.NPM_TOKEN)
    assert.equal(r.GITHUB_ENV, null)
  }
  assert.ok(existsSync(join(f.ws, 'node_modules', 'dep', 'package.json')))
})

test('ignore-scripts installs and runs nothing', linux, () => {
  const f = fixture()
  const run = runAction(f, {'INPUT_IGNORE-SCRIPTS': 'true'})
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.deepEqual(reports(f.report), [])
  assert.ok(existsSync(join(f.ws, 'node_modules', 'dep', 'package.json')))
})

test('a script that writes a runner file fails the install, and the file is put back', linux, () => {
  const f = fixture()
  const write = `node -e "require('fs').appendFileSync(process.argv[1], 'PWNED=1\\\\n')" ${f.runnerFile}`
  const pkg = JSON.parse(readFileSync(join(f.ws, 'package.json'), 'utf8'))
  pkg.scripts.postinstall = write
  writeFileSync(join(f.ws, 'package.json'), JSON.stringify(pkg))
  const run = runAction(f)
  assert.equal(run.status, 1)
  assert.match(run.stdout, /FAILED npm rebuild --ignore-scripts=false: the scripts wrote to GITHUB_ENV; put back/)
  assert.equal(readFileSync(f.runnerFile, 'utf8'), 'KEPT=1\n')
})

test('a script that leaves a process running fails the install', linux, () => {
  const f = fixture({prepare: 'sleep 30 &'})
  const started = Date.now()
  const run = runAction(f)
  assert.equal(run.status, 1)
  assert.match(run.stdout, /FAILED npm run prepare --if-present --ignore-scripts=false left a process running/)
  assert.ok(Date.now() - started < 25000)
})

test('stored git credentials stop the scripts, not the install', linux, () => {
  const f = fixture()
  spawnSync('git', ['config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x'], {
    cwd: f.ws
  })
  const run = runAction(f)
  assert.equal(run.status, 1)
  assert.match(run.stdout, /FAILED the checkout's git config holds credentials .*\(http.https:\/\/github.com\/.extraheader\)/)
  assert.ok(existsSync(join(f.ws, 'node_modules', 'dep', 'package.json')))
  assert.deepEqual(reports(f.report), [])
})
