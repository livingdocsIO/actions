import {createHash} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'

export const VERSION = '1.0.0'
// The release's SHA256SUMS: this commit pins the binaries, not only the tag.
export const SHA256 = {
  'aarch64-apple-darwin': '4ae482646fb0242252386a0ee4369f826c48b5883709f8a0c66ff16eb7fcd814',
  'aarch64-unknown-linux-musl': '7bafc3e975645e414ec63a15578681319cc5d6118f89a049b798e644746d49a6',
  'x86_64-apple-darwin': '0eaf68d2e02edc871b367eeb1d933515762bfb07090a3239075c21164c222a1b',
  'x86_64-unknown-linux-musl': 'fb10a785c2312c3bffa756f76080a354c62b83ed1521ee79d5fc35d50384915f'
}
const RELEASES = 'https://github.com/marcbachmann/relcut/releases/download'

export function target(platform = process.platform, arch = process.arch) {
  const os = {linux: 'unknown-linux-musl', darwin: 'apple-darwin'}[platform]
  const cpu = {x64: 'x86_64', arm64: 'aarch64'}[arch]
  if (!os || !cpu) throw new Error(`no relcut build for ${platform} ${arch}`)
  return `${cpu}-${os}`
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

// A binary already in dir is checked too: an earlier step could have written it.
export async function installRelcut({dir, platform, arch, fetch = globalThis.fetch, attempts = 3}) {
  const build = target(platform, arch)
  const expected = SHA256[build]
  const bin = join(dir, VERSION, build, 'relcut')
  if (existsSync(bin) && sha256(readFileSync(bin)) === expected) return bin

  const url = `${RELEASES}/v${VERSION}/relcut-${build}`
  let body, error
  for (let i = 0; i < attempts && !body; i++) {
    try {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      body = Buffer.from(await res.arrayBuffer())
    } catch (err) {
      error = err
    }
  }
  if (!body) throw new Error(`downloading ${url} failed: ${error.message}`)
  if (sha256(body) !== expected) throw new Error(`relcut-${build} of v${VERSION} does not match its SHA-256`)

  mkdirSync(dirname(bin), {recursive: true})
  writeFileSync(`${bin}.download`, body)
  chmodSync(`${bin}.download`, 0o755)
  renameSync(`${bin}.download`, bin)
  return bin
}
