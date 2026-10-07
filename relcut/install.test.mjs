import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {installRelcut, MIN_VERSION, resolveVersion, target} from './install.mjs'

const RELEASES = 'https://github.com/marcbachmann/relcut/releases/download'
const BUILD = 'x86_64-unknown-linux-musl'

test('target names the release asset', () => {
  assert.equal(target('linux', 'x64'), BUILD)
  assert.equal(target('linux', 'arm64'), 'aarch64-unknown-linux-musl')
  assert.equal(target('darwin', 'arm64'), 'aarch64-apple-darwin')
  assert.throws(() => target('win32', 'x64'), /no relcut build for win32 x64/)
})

const tags = (...names) => names.map((name, i) => `${String(i).padStart(40, '0')}\trefs/tags/${name}`).join('\n') + '\n'

test('resolves the newest release of the floor major, numerically', () => {
  const lsRemote = () => tags('v0.9.0', 'v1.0.0', 'v1.0.1', 'v1.2.0', 'v1.10.0', 'v1.9.9', 'v1.11.0-rc.1', 'v2.0.0')
  assert.equal(resolveVersion({lsRemote, floor: '1.0.1'}), '1.10.0')
})

test('refuses tags without a release at or above the floor', () => {
  const lsRemote = () => tags('v1.0.0', 'v2.3.0')
  assert.throws(() => resolveVersion({lsRemote, floor: '1.0.1'}), /no relcut 1\.x release at or above 1\.0\.1/)
})

test('a wanted version pins it without asking the tags', () => {
  const lsRemote = () => {
    throw new Error('asked the tags')
  }
  assert.equal(resolveVersion({wanted: 'v1.0.0', lsRemote}), '1.0.0')
  assert.equal(resolveVersion({wanted: '2.1.0', lsRemote}), '2.1.0')
  assert.throws(() => resolveVersion({wanted: 'latest', lsRemote}), /relcut-version latest is no version/)
})

test('the floor is a release of the major this copy follows', () => {
  assert.match(MIN_VERSION, /^1\.\d+\.\d+$/)
})

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const sums = (binary, build = BUILD) => `${sha256(binary)}  relcut-${build}\n`

// A release's assets by name; anything else is a 404.
function release(files) {
  const urls = []
  const fetch = async (url) => {
    urls.push(url)
    const body = files[url.split('/').pop()]
    if (body === undefined) return {ok: false, status: 404}
    return {ok: true, status: 200, arrayBuffer: async () => Buffer.from(body)}
  }
  return {fetch, urls}
}

const install = (opts) => installRelcut({version: '1.2.3', platform: 'linux', arch: 'x64', ...opts})

test('installs the binary its release SHA256SUMS name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch, urls} = release({SHA256SUMS: sums('good'), [`relcut-${BUILD}`]: 'good'})
  const bin = await install({dir, fetch})
  assert.equal(bin, join(dir, '1.2.3', BUILD, 'relcut'))
  assert.equal(readFileSync(bin, 'utf8'), 'good')
  assert.ok(statSync(bin).mode & 0o100, 'executable')
  assert.deepEqual(urls, [`${RELEASES}/v1.2.3/SHA256SUMS`, `${RELEASES}/v1.2.3/relcut-${BUILD}`])
})

test('refuses a download that does not match the SHA256SUMS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch} = release({SHA256SUMS: sums('good'), [`relcut-${BUILD}`]: 'evil'})
  await assert.rejects(install({dir, fetch}), /relcut-x86_64-unknown-linux-musl of v1\.2\.3 does not match its SHA256SUMS/)
})

test('refuses SHA256SUMS without the build', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch} = release({SHA256SUMS: sums('good', 'aarch64-apple-darwin'), [`relcut-${BUILD}`]: 'good'})
  await assert.rejects(install({dir, fetch}), /SHA256SUMS of relcut v1\.2\.3 have no relcut-x86_64-unknown-linux-musl/)
})

test('retries a failed download and names the URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const urls = []
  const fetch = async (url) => {
    urls.push(url)
    return {ok: false, status: 503}
  }
  await assert.rejects(install({dir, fetch}), /downloading .*\/v1\.2\.3\/SHA256SUMS failed: HTTP 503/)
  assert.equal(urls.length, 3)
})

test('replaces a binary an earlier step changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const bin = join(dir, '1.2.3', BUILD, 'relcut')
  mkdirSync(join(bin, '..'), {recursive: true})
  writeFileSync(bin, 'tampered')
  const {fetch, urls} = release({SHA256SUMS: sums('good'), [`relcut-${BUILD}`]: 'good'})
  assert.equal(await install({dir, fetch}), bin)
  assert.equal(readFileSync(bin, 'utf8'), 'good')
  assert.equal(urls.length, 2)
})

test('keeps a binary that matches without downloading it again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const bin = join(dir, '1.2.3', BUILD, 'relcut')
  mkdirSync(join(bin, '..'), {recursive: true})
  writeFileSync(bin, 'good')
  const {fetch, urls} = release({SHA256SUMS: sums('good')})
  assert.equal(await install({dir, fetch}), bin)
  assert.deepEqual(urls, [`${RELEASES}/v1.2.3/SHA256SUMS`])
})
