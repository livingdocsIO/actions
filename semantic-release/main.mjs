// Installs semantic-release with its plugins for this action alone and runs it
// on the action's node, with the job's npm when it can publish, else with one
// setup-node installs.
//
// setup-node's install() at the same ref as this action puts nothing on the
// job's PATH, env or outputs, so the job's own node, npm and npmrc stay what
// the workflow set up.
//
// The packages go into a fresh directory in RUNNER_TEMP, from the lockfile,
// with --ignore-scripts: semantic-release can mint the npm publish token, so no
// install script may run, and nothing is written to the consumer's
// node_modules or to a cache a later job runs from. On our runners ~/.npm is
// the host's pre-populated npm cache, which makes this an offline install once
// the lockfile is in it.
import {spawnSync} from 'node:child_process'
import {appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {delimiter, join, resolve} from 'node:path'
import {install, SetupError, writeNpmrc} from '../setup-node/install.mjs'
import {canRelease, configFiles, dryRunArgs, githubToken, localBins, releasePlan} from './release.mjs'

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
const annotate = (level, message) =>
  console.log(`::${level}::semantic-release: ${message.replaceAll('%', '%25').replaceAll('\n', '%0A')}`)
const fail = (message) => {
  annotate('error', message)
  process.exit(1)
}

// Nothing spawned from here gets the inputs, the runner's own credentials or
// a NODE_OPTIONS an earlier step set. The id-token request variables stay, npm
// trusted publishing needs them.
const STRIPPED = ['ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RUNTIME_URL', 'ACTIONS_RESULTS_URL', 'ACTIONS_CACHE_URL', 'NODE_OPTIONS']
const env = {...process.env}
for (const key of Object.keys(env)) {
  if (key.startsWith('INPUT_') || STRIPPED.includes(key)) delete env[key]
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, {env, encoding: 'utf8', ...opts})
const version = (cmd) => {
  const res = run(cmd, ['--version'])
  return res.status === 0 ? res.stdout.trim() : undefined
}

function jobCanRelease() {
  const node = version('node')
  const npm = node && version('npm')
  if (!npm) return false
  console.log(`Job has node ${node}, npm ${npm}`)
  return canRelease(node, npm)
}

const cwd = resolve(
  process.env.GITHUB_WORKSPACE ?? process.cwd(),
  input('working-directory') || '.'
)

const unsupported = configFiles(cwd)
if (unsupported.length) {
  fail(`${unsupported.join(', ')} is not supported, move the config to package.json \`release\``)
}

for (const bin of localBins(cwd)) {
  annotate('warning', `npm will run with ${bin}; release in a job that installs no dependencies`)
}

let preset, args
try {
  const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  const plan = releasePlan(pkg.release, input('preset'))
  for (const warning of plan.warnings) annotate('warning', warning)
  preset = plan.preset
  args = dryRunArgs(input('dry-run'))
} catch (err) {
  fail(err.message)
}

const nodeVersion = input('node-version')
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP, 'semantic-release.'))
let nodeInstalled = false
if (!nodeVersion && jobCanRelease()) {
  console.log("Releasing with the job's node")
} else {
  if (!nodeVersion)
    console.log(
      'Installing node: semantic-release needs node ^22.14.0 || >=24.10.0 with npm >= 11.5.1'
    )
  const temp = join(scratch, 'setup-node')
  mkdirSync(temp)
  try {
    const node = await install({nodeVersion, env: {...process.env, RUNNER_TEMP: temp}})
    env.PATH = `${node.bin}${delimiter}${env.PATH}`
    // No npmrc of its own when the job already has a global one, e.g. from its
    // own setup-node step. That one is inherited and stays in effect.
    const npmrc = writeNpmrc({...process.env, RUNNER_TEMP: temp})
    if (npmrc) env.NPM_CONFIG_GLOBALCONFIG = npmrc
  } catch (err) {
    fail(err instanceof SetupError ? err.message : err.stack)
  }
  nodeInstalled = true
}

const dir = join(scratch, 'release')
mkdirSync(dir)

for (const entry of ['package.json', 'package-lock.json', 'presets', 'plugins']) {
  cpSync(join(import.meta.dirname, entry), join(dir, entry), {recursive: true})
}

const started = Date.now()
const flags = ['--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund']
const opts = {cwd: dir, stdio: 'inherit'}

// From inside dir, so the consumer's .npmrc is not read.
if (run('npm', ['ci', '--omit=dev', ...flags], opts).status !== 0) fail('npm ci failed')

const installed = JSON.parse(
  readFileSync(join(dir, 'node_modules/semantic-release/package.json'), 'utf8')
).version
console.log(
  `Installed semantic-release ${installed} in ${Math.round((Date.now() - started) / 1000)}s`
)

appendFileSync(
  process.env.GITHUB_OUTPUT,
  `node-installed=${nodeInstalled}\nnode-version=${version('node')}\nnpm-version=${version('npm')}\n`
)

env.GH_TOKEN = githubToken({
  token: input('token'),
  jobToken: input('job-token'),
  stateDir: process.env.GHA_JOB_STATE_DIR || join(homedir(), '.gha'),
  repository: process.env.GITHUB_REPOSITORY
})
// semantic-release puts these into the URL of each push only, never into the
// git config, so the checkout keeps no credentials.
env.GIT_CREDENTIALS = `x-access-token:${env.GH_TOKEN}`
// No lifecycle script of the package runs next to the tokens during npm
// version, pack or publish; plugins/prepack.cjs runs prepack alone, without
// them. The variable outranks any .npmrc.
env.npm_config_ignore_scripts = 'true'

if (preset) args.unshift('--extends', join(dir, 'presets', `${preset}.cjs`))

// The action's own node, never a `node` an earlier step put on PATH: this
// process holds the release App token. npm and git still come from PATH.
const bin = join(dir, 'node_modules/semantic-release/bin/semantic-release.js')
const release = run(process.execPath, [bin, ...args], {cwd, stdio: 'inherit'})
if (release.error) fail(release.error.message)
process.exit(release.status ?? 1)
