// npm ci the way relcut's prepare runs it: the install that may hold a read token
// runs no script, and the scripts run afterwards without any credential.
import {spawn, spawnSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import {delimiter, join} from 'node:path'
import {SetupError} from './install.mjs'

const MARKERS = ['TOKEN', 'SECRET', 'PASSWORD', '_AUTH']
const RUNNER_FILES = [
  'GITHUB_ENV',
  'GITHUB_PATH',
  'GITHUB_OUTPUT',
  'GITHUB_STATE',
  'GITHUB_STEP_SUMMARY'
]
export const LOCKFILES = ['npm-shrinkwrap.json', 'package-lock.json']

export const isCredential = (name) =>
  name.startsWith('INPUT_') || MARKERS.some((m) => name.toUpperCase().includes(m))

export function flag(name, value) {
  if (value === '' || value === 'false') return false
  if (value === 'true') return true
  throw new SetupError(`${name} must be true or false, not '${value}'`)
}

// Credential-like variables stay, emptied: npm refuses a .npmrc that names an unset one.
export function scriptEnv(env, bins) {
  const out = {}
  for (const [name, value] of Object.entries(env)) {
    if (RUNNER_FILES.includes(name)) continue
    if (name.startsWith('INPUT_')) continue
    out[name] = isCredential(name) ? '' : value
  }
  out.PATH = [...bins, env.PATH].join(delimiter)
  return out
}

export function lockfile(dir) {
  for (const name of LOCKFILES) {
    const file = join(dir, name)
    if (existsSync(file) && readFileSync(file, 'utf8').trim()) {
      const lock = JSON.parse(readFileSync(file, 'utf8'))
      const scripted = Object.entries(lock.packages ?? {}).filter(
        ([path, p]) => path && p.hasInstallScript
      )
      return {name, scripted: scripted.length}
    }
  }
  throw new SetupError(`install needs an npm-shrinkwrap.json or package-lock.json in ${dir}`)
}

export function storedGitCredentials(dir, run = spawnSync) {
  const git = run('git', ['config', '--local', '--includes', '--list', '--null'], {
    cwd: dir,
    encoding: 'utf8'
  })
  if (git.status !== 0) return []
  return git.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const nl = entry.indexOf('\n')
      return nl < 0 ? [entry, ''] : [entry.slice(0, nl), entry.slice(nl + 1)]
    })
    .filter(([key, value]) => {
      const k = key.toLowerCase()
      const userinfo = value.split('://')[1]?.split('/')[0]?.split('@')
      return (
        (k.startsWith('http.') && k.endsWith('.extraheader')) ||
        k.startsWith('credential.') ||
        (userinfo?.length > 1 && userinfo.slice(0, -1).join('@').includes(':'))
      )
    })
    .map(([key]) => key)
}

// /proc/<pid>/environ shows this process's starting environment to every process
// of the job's user, the scripts included: the credentials in it are zeroed in place.
export function scrubEnviron(isSecret = isCredential) {
  if (process.platform !== 'linux') return false
  const stat = readFileSync('/proc/self/stat', 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  const [start, end] = [fields[47], fields[48]].map(Number)
  const length = end - start
  const fd = openSync('/proc/self/mem', 'r+')
  try {
    const region = Buffer.alloc(length)
    readSync(fd, region, 0, length, start)
    let at = 0
    while (at < length) {
      const nul = region.indexOf(0, at)
      const stop = nul < 0 ? length : nul
      const eq = region.indexOf(0x3d, at)
      if (eq > at && eq < stop && isSecret(region.toString('utf8', at, eq))) {
        const zeros = Buffer.alloc(stop - eq - 1)
        writeSync(fd, zeros, 0, zeros.length, start + eq + 1)
      }
      at = stop + 1
    }
  } finally {
    closeSync(fd)
  }
  return true
}

// Put back as plain files: a symlink or hard link a script left at the path
// would carry later writes elsewhere.
function snapshotRunnerFiles(env) {
  const files = RUNNER_FILES.map((name) => env[name] && [name, env[name]])
    .filter(Boolean)
    .map(([name, path]) => [name, path, existsSync(path) ? readFileSync(path) : undefined])
  return () => {
    const changed = []
    for (const [name, path, before] of files) {
      let plain = false
      let now
      try {
        plain = lstatSync(path).isFile()
        now = readFileSync(path)
      } catch {}
      if (plain && before && now?.equals(before)) continue
      rmSync(path, {recursive: true, force: true})
      if (before) writeFileSync(path, before)
      changed.push(name)
    }
    return changed
  }
}

function stopCommands(print) {
  const token = randomBytes(16).toString('hex')
  print(`::stop-commands::${token}`)
  return () => print(`::${token}::`)
}

// The scripts lead a process group of their own, and nothing in it outlives npm.
function runScripts(npm, args, {cwd, env}) {
  return new Promise((done, fail) => {
    const child = spawn(npm, args, {cwd, env, stdio: 'inherit', detached: true})
    child.on('error', fail)
    child.on('exit', (code, signal) => {
      let leftover = false
      try {
        process.kill(-child.pid, 0)
        leftover = true
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
      done({code, signal, leftover})
    })
  })
}

export async function npmInstall({
  bins,
  npmrc,
  token = '',
  ignoreScripts = false,
  workingDirectory = '',
  env = process.env,
  print = console.log
}) {
  const workspace = env.GITHUB_WORKSPACE || process.cwd()
  const cwd = workingDirectory ? join(workspace, workingDirectory) : workspace
  const npm = join(bins[0], 'npm')
  const {name, scripted} = lockfile(cwd)

  const base = scriptEnv(env, bins)
  if (npmrc) base.NPM_CONFIG_GLOBALCONFIG = npmrc

  const temp = mkdtempSync(join(env.RUNNER_TEMP || cwd, 'setup-node-ci.'))
  const ciEnv = {...base}
  if (token) {
    const userconfig = join(temp, 'npmrc')
    writeFileSync(userconfig, '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n')
    Object.assign(ciEnv, {NPM_TOKEN: token, NPM_CONFIG_USERCONFIG: userconfig})
  }
  const args = ['ci', '--ignore-scripts']
  print(`npm ${args.join(' ')}, from ${name}${token ? ', with the read token' : ''}`)
  const resume = stopCommands(print)
  const ci = spawnSync(npm, args, {cwd, env: ciEnv, stdio: 'inherit'})
  resume()
  rmSync(temp, {recursive: true, force: true})
  if (ci.status !== 0) {
    const reason = ci.error?.message ?? ci.signal ?? `exit code ${ci.status}`
    throw new SetupError(`npm ${args.join(' ')} failed with ${reason}`)
  }
  if (ignoreScripts) return

  const stored = storedGitCredentials(cwd)
  if (stored.length) {
    throw new SetupError(
      `the checkout's git config holds credentials every npm script could read (${stored.join(', ')}); check out without persist-credentials, or set ignore-scripts: true`
    )
  }
  scrubEnviron()

  print(`Running the install scripts of the package and ${scripted} dependencies, without credentials`)
  for (const step of [
    ['rebuild', '--ignore-scripts=false'],
    ['run', 'prepare', '--if-present', '--ignore-scripts=false']
  ]) {
    const restore = snapshotRunnerFiles(env)
    const resume = stopCommands(print)
    const ran = await runScripts(npm, step, {cwd, env: base})
    resume()
    const changed = restore()
    const line = `npm ${step.join(' ')}`
    if (ran.code !== 0) {
      throw new SetupError(`${line} failed with ${ran.signal ?? `exit code ${ran.code}`}`)
    }
    if (ran.leftover) throw new SetupError(`${line} left a process running; it was killed`)
    if (changed.length) {
      throw new SetupError(`${line}: the scripts wrote to ${changed.join(', ')}; put back`)
    }
  }
}
