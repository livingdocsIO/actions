import {createHash} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {download} from '../setup-node/install.mjs'

// The lowest relcut this copy runs, and the major it follows: every run takes
// the newest release of that major in releases.json, whose sha256 per build
// are the only ones a download is checked against. The pin-update workflow
// opens a pull request for each new release.
export const MIN_VERSION = '1.0.1'
export const PINS = JSON.parse(readFileSync(new URL('./releases.json', import.meta.url), 'utf8'))
const REPO = 'https://github.com/marcbachmann/relcut'
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/
const ATTEMPT_TIMEOUT = 10000

export function target(platform = process.platform, arch = process.arch) {
  const os = {linux: 'unknown-linux-musl', darwin: 'apple-darwin'}[platform]
  const cpu = {x64: 'x86_64', arm64: 'aarch64'}[arch]
  if (!os || !cpu) throw new Error(`no relcut build for ${platform} ${arch}`)
  return `${cpu}-${os}`
}

export function resolveVersion({wanted = '', floor = MIN_VERSION, pins = PINS} = {}) {
  if (wanted) {
    if (!SEMVER.test(wanted)) throw new Error(`relcut-version ${wanted} is no version, e.g. ${floor}`)
    const version = wanted.replace(/^v/, '')
    if (!pins[version]) throw new Error(`relcut ${version} has no sha256 pinned in relcut/releases.json of livingdocsIO/actions; add its hashes there`)
    return version
  }
  const lowest = parse(floor)
  const newest = Object.keys(pins)
    .map(parse)
    .filter((version) => version && version[0] === lowest[0] && compare(version, lowest) >= 0)
    .sort(compare)
    .pop()
  if (!newest) throw new Error(`relcut/releases.json pins no relcut ${lowest[0]}.x release at or above ${floor}`)
  return newest.join('.')
}

const parse = (version) => SEMVER.exec(version)?.slice(1, 4).map(Number)
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

// A binary already in dir is checked too: an earlier step could have written it.
export async function installRelcut({dir, version, platform, arch, pins = PINS, timeout = ATTEMPT_TIMEOUT, ...retry}) {
  const build = target(platform, arch)
  const expected = pins[version]?.[build]
  if (!expected) throw new Error(`relcut/releases.json of livingdocsIO/actions pins no sha256 for relcut ${version} relcut-${build}; add it there`)
  const release = `${REPO}/releases/download/v${version}`

  const bin = join(dir, version, build, 'relcut')
  if (existsSync(bin) && sha256(readFileSync(bin)) === expected) return bin

  const body = await download(`${release}/relcut-${build}`, timeout, retry)
  if (sha256(body) !== expected) throw new Error(`relcut-${build} of v${version} does not match the sha256 pinned in relcut/releases.json`)
  mkdirSync(dirname(bin), {recursive: true})
  writeFileSync(`${bin}.download`, body)
  chmodSync(`${bin}.download`, 0o755)
  renameSync(`${bin}.download`, bin)
  return bin
}
