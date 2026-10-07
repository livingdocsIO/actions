import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'

// The lowest relcut this copy runs, and the major it follows: every run takes
// the newest release of that major, so a fix reaches every repository without
// a pin bump here and in its workflows.
export const MIN_VERSION = '1.0.1'
const REPO = 'https://github.com/marcbachmann/relcut'
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/

export function target(platform = process.platform, arch = process.arch) {
  const os = {linux: 'unknown-linux-musl', darwin: 'apple-darwin'}[platform]
  const cpu = {x64: 'x86_64', arm64: 'aarch64'}[arch]
  if (!os || !cpu) throw new Error(`no relcut build for ${platform} ${arch}`)
  return `${cpu}-${os}`
}

export function resolveVersion({wanted = '', floor = MIN_VERSION, lsRemote = runLsRemote} = {}) {
  if (wanted) {
    if (!SEMVER.test(wanted)) throw new Error(`relcut-version ${wanted} is no version, e.g. ${floor}`)
    return wanted.replace(/^v/, '')
  }
  const lowest = parse(floor)
  let newest
  for (const line of lsRemote().split('\n')) {
    const version = parse(line.split('\t')[1]?.replace(/^refs\/tags\//, '') ?? '')
    if (version && version[0] === lowest[0] && (!newest || compare(version, newest) > 0)) newest = version
  }
  if (!newest || compare(newest, lowest) < 0) {
    throw new Error(`no relcut ${lowest[0]}.x release at or above ${floor} in the tags of ${REPO}`)
  }
  return newest.join('.')
}

const parse = (version) => SEMVER.exec(version)?.slice(1, 4).map(Number)
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

// Outside the checkout, so its git config has no say.
function runLsRemote() {
  const git = spawnSync('git', ['ls-remote', '--tags', '--refs', `${REPO}.git`], {
    cwd: tmpdir(),
    encoding: 'utf8',
    env: {...process.env, GIT_TERMINAL_PROMPT: '0'}
  })
  if (git.status !== 0) throw new Error(`git ls-remote ${REPO} failed: ${git.error?.message ?? git.stderr.trim()}`)
  return git.stdout
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

// The release's SHA256SUMS on every run, as relcut's own setup does: the
// releases are immutable, so a version's binaries cannot change once it is
// out. A binary already in dir is checked too: an earlier step could have
// written it.
export async function installRelcut({dir, version, platform, arch, fetch = globalThis.fetch, attempts = 3}) {
  const build = target(platform, arch)
  const release = `${REPO}/releases/download/v${version}`
  const sums = (await download(`${release}/SHA256SUMS`, fetch, attempts)).toString()
  const expected = sums
    .split('\n')
    .map((line) => line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/))
    .find((sum) => sum && sum[2] === `relcut-${build}`)?.[1]
  if (!expected) throw new Error(`the SHA256SUMS of relcut v${version} have no relcut-${build}`)

  const bin = join(dir, version, build, 'relcut')
  if (existsSync(bin) && sha256(readFileSync(bin)) === expected) return bin

  const body = await download(`${release}/relcut-${build}`, fetch, attempts)
  if (sha256(body) !== expected) throw new Error(`relcut-${build} of v${version} does not match its SHA256SUMS`)
  mkdirSync(dirname(bin), {recursive: true})
  writeFileSync(`${bin}.download`, body)
  chmodSync(`${bin}.download`, 0o755)
  renameSync(`${bin}.download`, bin)
  return bin
}

async function download(url, fetch, attempts) {
  let error
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      error = err
    }
  }
  throw new Error(`downloading ${url} failed: ${error.message}`)
}
