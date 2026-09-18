// Installs relcut, then becomes relcut through execve: no node process stays
// behind whose environment still holds the tokens.
import {spawnSync} from 'node:child_process'
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {delimiter, join, resolve} from 'node:path'
import {install, SetupError, writeNpmrc} from '../setup-node/install.mjs'
import {atLeast, fromRelease, githubToken, patchConstraint} from './compat.mjs'
import {installRelcut, resolveVersion} from './install.mjs'

const OWN = ['COMMAND', 'RELCUT-VERSION', 'GITHUB-TOKEN', 'JOB-TOKEN']

const input = (name) => (process.env[`INPUT_${name}`] ?? '').trim()
const annotate = (level, message) => console.log(`::${level}::relcut: ${message.replaceAll('\n', ' ')}`)
const fail = (message) => {
  annotate('error', message)
  process.exit(1)
}

if (typeof process.execve !== 'function') fail(`node ${process.version} has no process.execve`)

const env = {}
for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith('INPUT_')) env[key] = value
}

const settings = {}
const cwd = resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), input('WORKING-DIRECTORY') || '.')
const branch = process.env.GITHUB_BASE_REF || process.env.GITHUB_REF_NAME || ''
let patchOnly = false
if (existsSync(join(cwd, 'package.json'))) {
  try {
    const plan = fromRelease(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).release, branch)
    Object.assign(settings, plan.settings)
    patchOnly = plan.patchOnly
  } catch (err) {
    fail(err.message)
  }
}
for (const key of Object.keys(process.env)) {
  const name = key.startsWith('INPUT_') && key.slice('INPUT_'.length)
  if (name && !OWN.includes(name) && input(name)) settings[name.replace(/-/g, '_')] = input(name)
}
if (patchOnly && !settings.CONSTRAINT && branch.startsWith('release-')) {
  const constraint = patchConstraint({cwd, tagPrefix: settings.TAG_PREFIX ?? 'v'})
  if (constraint) {
    console.log(`Only patches on ${branch}: constraint ${constraint}`)
    settings.CONSTRAINT = constraint
  }
}

// Only a push needs the runner's token, and it can be read once per job: check
// and prepare take the job token, which also holds checks: write.
const command = input('COMMAND') || 'release'
const publishes = ['release', 'publish'].includes(command)
if (publishes) {
  settings.GITHUB_TOKEN = githubToken({
    token: input('GITHUB-TOKEN'),
    jobToken: input('JOB-TOKEN'),
    stateDir: process.env.GHA_JOB_STATE_DIR || join(homedir(), '.gha'),
    repository: process.env.GITHUB_REPOSITORY
  })
  if (!input('GITHUB-TOKEN') && settings.GITHUB_TOKEN === input('JOB-TOKEN')) {
    annotate('warning', 'no runner token for this repository; a tag pushed with the job token starts no tag workflow')
  }
  console.log(`::add-mask::${settings.GITHUB_TOKEN}`)
} else {
  settings.GITHUB_TOKEN = input('GITHUB-TOKEN') || input('JOB-TOKEN')
}

const scratch = mkdtempSync(join(process.env.RUNNER_TEMP, 'relcut.'))
let nodeInstalled = false
const trustedPublishing = publishes && settings.PUBLISH?.split(/[\s,]+/).includes('npm') && !settings.NPM_TOKEN
if (trustedPublishing && !jobCanPublish()) {
  console.log('Installing node: npm trusted publishing needs npm >= 11.5.1')
  const temp = join(scratch, 'setup-node')
  mkdirSync(temp)
  try {
    const node = await install({nodeVersion: '', env: {...process.env, RUNNER_TEMP: temp}})
    env.PATH = `${node.bin}${delimiter}${env.PATH}`
    const npmrc = writeNpmrc({...process.env, RUNNER_TEMP: temp})
    if (npmrc) env.NPM_CONFIG_GLOBALCONFIG = npmrc
  } catch (err) {
    fail(err instanceof SetupError ? err.message : err.stack)
  }
  nodeInstalled = true
}

let bin, version
try {
  version = await resolveVersion({wanted: input('RELCUT-VERSION')})
  bin = await installRelcut({dir: join(process.env.RUNNER_TEMP, 'relcut-bin'), version})
} catch (err) {
  fail(err.message)
}
appendFileSync(process.env.GITHUB_OUTPUT, `relcut-version=${version}\nnode-installed=${nodeInstalled}\n`)

for (const key of Object.keys(env)) {
  if (key.startsWith('RELCUT_')) delete env[key]
}
for (const [name, value] of Object.entries(settings)) env[`RELCUT_${name}`] = value
process.execve(bin, [bin, command], env)

function jobCanPublish() {
  const npm = spawnSync('npm', ['--version'], {env, encoding: 'utf8'})
  if (npm.status !== 0) return false
  console.log(`Job has npm ${npm.stdout.trim()}`)
  return atLeast(npm.stdout.trim(), '11.5.1')
}
