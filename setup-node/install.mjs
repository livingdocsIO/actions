// Resolves a version spec against the Node.js release index and installs that
// build, taking it from the host's node cache when it is there.
//
// The host cache (github-actions-self-hosted host/bin/gha-node-cache.sh) is
// mounted read-only and owned by a uid no container maps, so no job can alter a
// build another job will run. It also carries the release indexes, refreshed by
// the host every hour, so resolving a version costs no request. Nothing here
// writes to a cache that outlives the job: a build missing from the host cache
// is downloaded, checked against SHASUMS256.txt, and unpacked into RUNNER_TEMP.
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {basename, join} from 'node:path'

export const OFFICIAL = 'https://nodejs.org/dist'
export const UNOFFICIAL = 'https://unofficial-builds.nodejs.org/download/release'
export const PC_VARIANT = 'x64-pointer-compression'
const DAY = 86400000

export class SetupError extends Error {}

const baseOf = (variant) => (variant === PC_VARIANT ? UNOFFICIAL : OFFICIAL)

// In package.json the node entry of devEngines.runtime, volta.node or
// engines.node, in .tool-versions the nodejs line, in any other file, e.g.
// .nvmrc or .node-version, the first line that is not a comment.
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
    found = content.split('\n').map((l) => l.replace(/#.*/, '').trim()).find(Boolean)
  }

  found = String(found ?? '').replace(/\.x$/, '').replace(/\.\*$/, '')
  if (found.startsWith('^')) found = found.slice(1).split('.')[0]
  else if (found.startsWith('~')) found = found.slice(1).match(/^v?\d+(\.\d+)?/)?.[0] ?? found.slice(1)
  else if (found.startsWith('=')) found = found.slice(1)
  if (!found || /[\s<>|]/.test(found)) {
    throw new SetupError(`${name} names no single version ('${found}'), write e.g. 24 or ^24.1`)
  }
  return found
}

// `lts` is the newest LTS line, `lts-1` the one before it, and so on. A `-pc`
// suffix, as in `24-pc` or `lts-1-pc`, resolves against the pointer-compression
// builds alone. Without a version the newest LTS is taken, as its
// pointer-compression build on x64 when unofficial-builds has that exact
// version. Case does not matter.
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

// `lts-N` is the major of the N-th newest LTS line in the official index, so
// `lts-1` and `lts-1-pc` name the same line whatever the pointer-compression
// builds cover.
export function ltsMajor(index, n) {
  const majors = [...new Set(index.filter((e) => e.lts !== false).map(major))].sort((a, b) => b - a)
  return majors[n]
}

export function resolve(index, variant, spec) {
  const flavor = `linux-${variant}`
  const match = index.find((e) => {
    if (!e.files.includes(flavor)) return false
    if (spec === 'latest') return true
    if (spec.startsWith('lts/')) return String(e.lts).toLowerCase() === spec.slice(4)
    const v = e.version.slice(1)
    return v === spec || v.startsWith(`${spec}.`)
  })
  return match?.version.slice(1)
}

export const hasBuild = (index, variant, version) =>
  index.some((e) => e.version === `v${version}` && e.files.includes(`linux-${variant}`))

const released = (index, version) => Date.parse(index.find((e) => e.version === `v${version}`)?.date)

async function download(url, timeout) {
  let error
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {signal: AbortSignal.timeout(timeout)})
      if (res.ok) return Buffer.from(await res.arrayBuffer())
      error = new Error(`${url} returned ${res.status}`)
      if (res.status < 500 && res.status !== 429) break
    } catch (err) {
      error = err
    }
  }
  throw error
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

export async function selectBuild({nodeVersion, arch, trusted, temp}) {
  let {spec, pointerCompression} = parseSpec(nodeVersion)
  if (arch !== 'x64') {
    if (pointerCompression === 'true') throw new SetupError('the pointer-compression build exists for x64 only')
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

    // unofficial-builds stopped building some lines, e.g. 22 at 22.1.0; a build
    // lagging its line by a few days is a release that is still on its way.
    const official = await indexOf(arch)
    const newest = resolve(official, arch, spec)
    if (version && newest && version !== newest) {
      const lag = Math.floor((released(official, newest) - released(index, version)) / DAY)
      if (lag > 30) {
        throw new SetupError(
          `the newest pointer-compression build for '${nodeVersion}' is ${version}, ${lag} days behind ${newest}; drop the -pc suffix`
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
  const expected = sums.split('\n').find((l) => l.endsWith(`  ${file}`))?.split(' ')[0]
  if (!expected || createHash('sha256').update(tarball).digest('hex') !== expected) {
    throw new SetupError(`checksum mismatch for ${file}`)
  }

  const tmp = mkdtempSync(join(temp, 'setup-node.'))
  try {
    writeFileSync(join(tmp, file), tarball)
    mkdirSync(dir, {recursive: true})
    const tar = spawnSync('tar', ['-xzf', join(tmp, file), '-C', dir, '--strip-components=1'], {stdio: 'inherit'})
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

// Returns the installed build: its bin directory, version and whether it uses
// pointer compression.
export async function install({nodeVersion, nodeVersionFile, env = process.env}) {
  if (!nodeVersion && nodeVersionFile) {
    nodeVersion = await readVersionFile(nodeVersionFile, env.GITHUB_WORKSPACE || '.')
    console.log(`node-version '${nodeVersion}' from ${nodeVersionFile}`)
  } else if (nodeVersion && nodeVersionFile) {
    console.log('::warning::setup-node: node-version and node-version-file are both set, node-version wins')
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

// A global npmrc rather than NPM_CONFIG_* variables, which would outrank the
// repository's own .npmrc. From here, a project or user .npmrc, a variable or a
// flag each still override these. Returns undefined when the job has its own.
export function writeNpmrc(env = process.env) {
  if (env.NPM_CONFIG_GLOBALCONFIG || env.npm_config_globalconfig) return
  const npmrc = join(env.RUNNER_TEMP, 'setup-node.npmrc')
  writeFileSync(npmrc, 'loglevel=warn\naudit=false\nfund=false\nupdate-notifier=false\n')
  return npmrc
}
