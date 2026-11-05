// Takes builds from the host's read-only node cache, else downloads and verifies
// them into RUNNER_TEMP. Never writes to a cache that outlives the job.
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import {basename, join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

export const OFFICIAL = 'https://nodejs.org/dist'
export const UNOFFICIAL = 'https://unofficial-builds.nodejs.org/download/release'
export const PC_VARIANT = 'x64-pointer-compression'
export const NPM_REGISTRY = 'https://registry.npmjs.org'
export const NPM_MINIMUM = {24: '11.21.0', 26: '11.21.0'}
const DAY = 86400000
const PC_GRACE_DAYS = 14

export class SetupError extends Error {}

const baseOf = (variant) => (variant === PC_VARIANT ? UNOFFICIAL : OFFICIAL)

// package.json: devEngines.runtime, volta.node, engines.node. .tool-versions: the
// nodejs line. Other files: the first line that is not a comment.
export function versionFromFile(name, content) {
  let found
  if (name.endsWith('.json')) {
    const pkg = JSON.parse(content)
    const runtime = [pkg.devEngines?.runtime ?? []].flat()
    found = runtime.find((r) => r?.name === 'node')?.version || pkg.volta?.node || pkg.engines?.node
  } else if (name === '.tool-versions') {
    const fields = content.split('\n').map((l) => l.trim().split(/\s+/))
    found = fields.find(([tool]) => tool === 'nodejs' || tool === 'node')?.[1]
  } else {
    found = content
      .split('\n')
      .map((l) => l.replace(/#.*/, '').trim())
      .find(Boolean)
  }

  found = String(found ?? '')
    .replace(/\.x$/, '')
    .replace(/\.\*$/, '')
  if (found.startsWith('^')) found = found.slice(1).split('.')[0]
  else if (found.startsWith('~'))
    found = found.slice(1).match(/^v?\d+(\.\d+)?/)?.[0] ?? found.slice(1)
  else if (found.startsWith('=')) found = found.slice(1)
  if (!found || /[\s<>|]/.test(found)) {
    throw new SetupError(`${name} names no single version ('${found}'), write e.g. 24 or ^24.1`)
  }
  return found
}

// `lts-1` is the LTS line before the newest. `-pc` selects pointer-compression builds.
export function parseSpec(nodeVersion) {
  let spec = (nodeVersion ?? '').toLowerCase().replace(/^v/, '')
  let pointerCompression = spec ? 'false' : 'auto'
  if (spec.endsWith('-pc')) {
    spec = spec.slice(0, -3)
    pointerCompression = 'true'
  }
  if (spec === '' || spec === 'lts' || spec === 'lts/*') spec = 'lts-0'
  else if (spec === 'latest' || spec === 'current' || spec === 'node') spec = 'latest'
  return {spec, pointerCompression}
}

export function runnerArch(os = 'Linux', arch = 'X64') {
  if (os === 'Linux' && arch === 'X64') return 'x64'
  if (os === 'Linux' && arch === 'ARM64') return 'arm64'
  throw new SetupError(`unsupported runner ${os}/${arch}`)
}

const major = (entry) => Number(entry.version.slice(1).split('.')[0])

// From the official index, so `lts-1` and `lts-1-pc` name the same line.
export function ltsMajor(index, n) {
  const majors = [...new Set(index.filter((e) => e.lts !== false).map(major))].sort((a, b) => b - a)
  return majors[n]
}

function matches(entry, variant, spec) {
  if (!entry.files.includes(`linux-${variant}`)) return false
  if (spec === 'latest') return true
  if (spec.startsWith('lts/')) return String(entry.lts).toLowerCase() === spec.slice(4)
  const v = entry.version.slice(1)
  return v === spec || v.startsWith(`${spec}.`)
}

export const resolve = (index, variant, spec) =>
  index.find((e) => matches(e, variant, spec))?.version.slice(1)

export const hasBuild = (index, variant, version) =>
  index.some((e) => e.version === `v${version}` && e.files.includes(`linux-${variant}`))

// Waits 1, 2, 4 and 8 seconds between attempts, unless an error says it is permanent.
export async function retrying(attempt, {attempts = 5, wait = sleep} = {}) {
  for (let i = 0; ; i++) {
    try {
      return await attempt()
    } catch (err) {
      if (err.permanent || i + 1 >= attempts) throw err
      const ms = 1000 * 2 ** i
      console.log(`${err.message}, trying again in ${ms / 1000}s`)
      await wait(ms)
    }
  }
}

export function download(url, timeout, {fetch = globalThis.fetch, ...retry} = {}) {
  const failed = (reason) => new Error(`downloading ${url} failed: ${reason}`)
  const attempt = async () => {
    let res
    try {
      res = await fetch(url, {signal: AbortSignal.timeout(timeout)})
      if (res.ok) return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      throw failed(err.cause?.message ?? err.message)
    }
    const permanent = res.status < 500 && res.status !== 429
    throw Object.assign(failed(`HTTP ${res.status}`), {permanent})
  }
  return retrying(attempt, retry)
}

function indexLoader(trusted, temp) {
  const loaded = new Map()
  return async (variant) => {
    if (loaded.has(variant)) return loaded.get(variant)
    const cached = join(trusted, `index-${variant}.json`)
    const fetched = join(temp, `node-index-${variant}.json`)
    let path = [cached, fetched].find((p) => existsSync(p) && statSync(p).size > 0)
    if (!path) {
      try {
        writeFileSync(fetched, await download(`${baseOf(variant)}/index.json`, 30000))
      } catch {
        throw new SetupError(`could not fetch ${baseOf(variant)}/index.json`)
      }
      path = fetched
    }
    const index = JSON.parse(readFileSync(path, 'utf8'))
    loaded.set(variant, index)
    return index
  }
}

export async function selectBuild({nodeVersion, arch, trusted, temp, now = Date.now()}) {
  let {spec, pointerCompression} = parseSpec(nodeVersion)
  if (arch !== 'x64') {
    if (pointerCompression === 'true')
      throw new SetupError('the pointer-compression build exists for x64 only')
    pointerCompression = 'false'
  }
  const indexOf = indexLoader(trusted, temp)

  const lts = spec.match(/^lts-(\d+)$/)
  if (lts) {
    spec = String(ltsMajor(await indexOf(arch), Number(lts[1])) ?? '')
    if (!spec) throw new SetupError(`there is no LTS line '${nodeVersion}'`)
  }

  let variant, version
  if (pointerCompression === 'true') {
    variant = PC_VARIANT
    const index = await indexOf(variant)
    version = resolve(index, variant, spec)

    // unofficial-builds stopped building some lines, e.g. 22 at 22.1.0, and builds
    // a fresh release hours to days after nodejs.org does.
    const official = await indexOf(arch)
    const newest = resolve(official, arch, spec)
    if (version && newest && version !== newest) {
      const missing = official.filter(
        (e) => matches(e, arch, spec) && compareVersions(e.version, version) > 0
      )
      const days = Math.floor((now - Math.min(...missing.map((e) => Date.parse(e.date)))) / DAY)
      if (days > PC_GRACE_DAYS) {
        throw new SetupError(
          `the newest pointer-compression build for '${nodeVersion}' is ${version}, newer releases up to ${newest} have had none for ${days} days; drop the -pc suffix`
        )
      }
    }
  } else {
    variant = arch
    version = resolve(await indexOf(variant), variant, spec)
    if (version && pointerCompression === 'auto') {
      const pc = await indexOf(PC_VARIANT).catch(() => undefined)
      if (pc && hasBuild(pc, PC_VARIANT, version)) variant = PC_VARIANT
    }
  }
  if (!version) throw new SetupError(`no linux-${variant} build matches '${nodeVersion || 'lts'}'`)
  return {version, variant}
}

async function downloadBuild({version, variant, dir, temp}) {
  const base = `${baseOf(variant)}/v${version}`
  const file = `node-v${version}-linux-${variant}.tar.gz`
  const tarball = await download(`${base}/${file}`, 300000)
  const sums = (await download(`${base}/SHASUMS256.txt`, 30000)).toString()
  const expected = sums
    .split('\n')
    .find((l) => l.endsWith(`  ${file}`))
    ?.split(' ')[0]
  if (!expected || createHash('sha256').update(tarball).digest('hex') !== expected) {
    throw new SetupError(`checksum mismatch for ${file}`)
  }

  const tmp = mkdtempSync(join(temp, 'setup-node.'))
  try {
    writeFileSync(join(tmp, file), tarball)
    mkdirSync(dir, {recursive: true})
    const tar = spawnSync('tar', ['-xzf', join(tmp, file), '-C', dir, '--strip-components=1'], {
      stdio: 'inherit'
    })
    if (tar.status !== 0) throw new SetupError(`could not unpack ${file}`)
  } finally {
    rmSync(tmp, {recursive: true, force: true})
  }
}

export async function readVersionFile(nodeVersionFile, workspace) {
  const file = nodeVersionFile.startsWith('/') ? nodeVersionFile : join(workspace, nodeVersionFile)
  if (!existsSync(file)) throw new SetupError(`node-version-file ${nodeVersionFile} does not exist`)
  return versionFromFile(basename(file), readFileSync(file, 'utf8'))
}

export async function install({nodeVersion, nodeVersionFile, env = process.env}) {
  if (!nodeVersion && nodeVersionFile) {
    nodeVersion = await readVersionFile(nodeVersionFile, env.GITHUB_WORKSPACE || '.')
    console.log(`node-version '${nodeVersion}' from ${nodeVersionFile}`)
  } else if (nodeVersion && nodeVersionFile) {
    console.log(
      '::warning::setup-node: node-version and node-version-file are both set, node-version wins'
    )
  }

  const trusted = env.NODE_CACHE_DIR || '/opt/gha/node-cache'
  const temp = env.RUNNER_TEMP
  const arch = runnerArch(env.RUNNER_OS, env.RUNNER_ARCH)
  const {version, variant} = await selectBuild({nodeVersion, arch, trusted, temp})

  let dir = join(trusted, 'node', version, variant)
  if (existsSync(`${dir}.complete`)) {
    console.log(`Using node ${version} (${variant}) from the host cache`)
  } else {
    dir = join(temp, 'node', version, variant)
    await downloadBuild({version, variant, dir, temp})
    console.log(`Downloaded node ${version} (${variant}), not in the host cache`)
  }
  return {bin: join(dir, 'bin'), version: `v${version}`, pointerCompression: variant === PC_VARIANT}
}

export function compareVersions(a, b) {
  const [pa, pb] = [a, b].map((v) => v.replace(/^v/, '').split('-')[0].split('.').map(Number))
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1
  }
  return 0
}

export const bundledNpm = (bin) =>
  JSON.parse(readFileSync(join(bin, '..', 'lib', 'node_modules', 'npm', 'package.json'), 'utf8'))
    .version

// The npm version to install, or undefined to keep the bundled one. Without
// npm-version, NPM_MINIMUM raises an older bundled npm and keeps a newer one.
export function npmSpec({npmVersion, nodeVersion, bundled}) {
  const spec = (npmVersion ?? '').replace(/^v/, '')
  if (spec) return spec === bundled ? undefined : spec
  const minimum = NPM_MINIMUM[Number(nodeVersion.replace(/^v/, '').split('.')[0])]
  if (minimum && compareVersions(bundled, minimum) < 0) return minimum
}

async function resolveNpm(spec) {
  try {
    const {version, dist} = JSON.parse(
      (await download(`${NPM_REGISTRY}/npm/${encodeURIComponent(spec)}`, 30000)).toString()
    )
    return {version, tarball: dist.tarball, integrity: dist.integrity}
  } catch {
    throw new SetupError(`could not resolve npm-version '${spec}' on ${NPM_REGISTRY}`)
  }
}

async function downloadNpm({version, tarball, integrity, dir, temp}) {
  const [algorithm, expected] = integrity.split(/-(.*)/s)
  const file = basename(new URL(tarball).pathname)
  const data = await download(tarball, 120000)
  if (createHash(algorithm).update(data).digest('base64') !== expected) {
    throw new SetupError(`integrity mismatch for ${file}`)
  }

  const tmp = mkdtempSync(join(temp, 'setup-npm.'))
  try {
    writeFileSync(join(tmp, file), data)
    mkdirSync(dir, {recursive: true})
    const tar = spawnSync('tar', ['-xzf', join(tmp, file), '-C', dir, '--strip-components=1'], {
      stdio: 'inherit'
    })
    if (tar.status !== 0) throw new SetupError(`could not unpack npm ${version}`)
  } finally {
    rmSync(tmp, {recursive: true, force: true})
  }
}

// Returns the bin directory to put before node's, or undefined when node's npm stays.
export async function installNpm({npmVersion, node, env = process.env}) {
  const bundled = bundledNpm(node.bin)
  const spec = npmSpec({npmVersion, nodeVersion: node.version, bundled})
  if (!spec) return

  const trusted = env.NODE_CACHE_DIR || '/opt/gha/node-cache'
  const temp = env.RUNNER_TEMP
  let resolved
  if (!/^\d+\.\d+\.\d+$/.test(spec)) resolved = await resolveNpm(spec)
  const version = resolved?.version ?? spec
  if (version === bundled) return

  let dir = join(trusted, 'npm', version)
  if (existsSync(`${dir}.complete`)) {
    console.log(`Using npm ${version} from the host cache, node ${node.version} bundles ${bundled}`)
  } else {
    dir = join(temp, 'npm', version)
    await downloadNpm({...(resolved ?? (await resolveNpm(version))), dir, temp})
    console.log(`Downloaded npm ${version}, node ${node.version} bundles ${bundled}`)
  }

  const bin = join(temp, 'npm', `${version}-bin`)
  mkdirSync(bin, {recursive: true})
  for (const name of ['npm', 'npx']) {
    rmSync(join(bin, name), {force: true})
    symlinkSync(join(dir, 'bin', `${name}-cli.js`), join(bin, name))
  }
  return {bin, version}
}

// A global npmrc, so the repository's .npmrc, variables and flags still override it.
export function writeNpmrc(env = process.env) {
  if (env.NPM_CONFIG_GLOBALCONFIG || env.npm_config_globalconfig) return
  const npmrc = join(env.RUNNER_TEMP, 'setup-node.npmrc')
  writeFileSync(npmrc, 'loglevel=warn\naudit=false\nfund=false\nupdate-notifier=false\n')
  return npmrc
}
