import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {installRelcut, MIN_VERSION, PINS, resolveVersion, target} from './install.mjs'

const RELEASES = 'https://github.com/marcbachmann/relcut/releases/download'
const BUILD = 'x86_64-unknown-linux-musl'
const noWait = async () => {}

test('target names the release asset', () => {
  assert.equal(target('linux', 'x64'), BUILD)
  assert.equal(target('linux', 'arm64'), 'aarch64-unknown-linux-musl')
  assert.equal(target('darwin', 'arm64'), 'aarch64-apple-darwin')
  assert.throws(() => target('win32', 'x64'), /no relcut build for win32 x64/)
})

const pinned = (...versions) => Object.fromEntries(versions.map((version) => [version, {[BUILD]: '0'.repeat(64)}]))

test('resolves the newest pinned release of the floor major, numerically', () => {
  const pins = pinned('0.9.0', '1.0.0', '1.0.1', '1.2.0', '1.10.0', '1.9.9', '2.0.0')
  assert.equal(resolveVersion({pins, floor: '1.0.1'}), '1.10.0')
})

test('refuses pins without a release at or above the floor', () => {
  assert.throws(() => resolveVersion({pins: pinned('1.0.0', '2.3.0'), floor: '1.0.1'}), /pins no relcut 1\.x release at or above 1\.0\.1/)
})

test('a wanted version must be pinned', () => {
  const pins = pinned('1.0.0', '2.1.0')
  assert.equal(resolveVersion({wanted: 'v1.0.0', pins}), '1.0.0')
  assert.equal(resolveVersion({wanted: '2.1.0', pins}), '2.1.0')
  assert.throws(() => resolveVersion({wanted: '1.0.3', pins}), /relcut 1\.0\.3 has no sha256 pinned in relcut\/releases\.json/)
  assert.throws(() => resolveVersion({wanted: 'latest', pins}), /relcut-version latest is no version/)
})

test('every pinned release has a sha256 for every build', () => {
  const builds = [['linux', 'x64'], ['linux', 'arm64'], ['darwin', 'x64'], ['darwin', 'arm64']].map(([p, a]) => target(p, a))
  assert.ok(Object.keys(PINS).length > 0)
  for (const [version, sums] of Object.entries(PINS)) {
    assert.match(version, /^\d+\.\d+\.\d+$/)
    assert.deepEqual(Object.keys(sums).sort(), builds.sort(), version)
    for (const sum of Object.values(sums)) assert.match(sum, /^[0-9a-f]{64}$/, version)
  }
  assert.equal(resolveVersion(), Object.keys(PINS).sort().pop())
})

test('the floor is a release of the major this copy follows', () => {
  assert.match(MIN_VERSION, /^1\.\d+\.\d+$/)
})

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const pins = (binary, build = BUILD) => ({'1.2.3': {[build]: sha256(binary)}})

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

const install = (opts) => installRelcut({version: '1.2.3', platform: 'linux', arch: 'x64', pins: pins('good'), wait: noWait, ...opts})

test('installs the binary its pinned sha256 names, fetching only the binary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch, urls} = release({SHA256SUMS: `${sha256('evil')}  relcut-${BUILD}\n`, [`relcut-${BUILD}`]: 'good'})
  const bin = await install({dir, fetch})
  assert.equal(bin, join(dir, '1.2.3', BUILD, 'relcut'))
  assert.equal(readFileSync(bin, 'utf8'), 'good')
  assert.ok(statSync(bin).mode & 0o100, 'executable')
  assert.deepEqual(urls, [`${RELEASES}/v1.2.3/relcut-${BUILD}`])
})

test('refuses a download that does not match the pinned sha256, whatever the release SHA256SUMS say', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch} = release({SHA256SUMS: `${sha256('evil')}  relcut-${BUILD}\n`, [`relcut-${BUILD}`]: 'evil'})
  await assert.rejects(install({dir, fetch}), /relcut-x86_64-unknown-linux-musl of v1\.2\.3 does not match the sha256 pinned in relcut\/releases\.json/)
})

test('refuses a version or build without a pinned sha256 before downloading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch, urls} = release({[`relcut-${BUILD}`]: 'good'})
  await assert.rejects(install({dir, fetch, version: '1.2.4'}), /pins no sha256 for relcut 1\.2\.4 relcut-x86_64-unknown-linux-musl; add it there/)
  await assert.rejects(install({dir, fetch, pins: pins('good', 'aarch64-apple-darwin')}), /pins no sha256 for relcut 1\.2\.3 relcut-x86_64-unknown-linux-musl/)
  assert.deepEqual(urls, [])
})

test('retries a failed download and names the URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const urls = []
  const fetch = async (url) => {
    urls.push(url)
    return {ok: false, status: 503}
  }
  await assert.rejects(install({dir, fetch}), /downloading .*\/v1\.2\.3\/relcut-x86_64-unknown-linux-musl failed: HTTP 503/)
  assert.equal(urls.length, 5)
})

test('a 404 fails at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch, urls} = release({})
  await assert.rejects(install({dir, fetch}), /downloading .*\/v1\.2\.3\/relcut-x86_64-unknown-linux-musl failed: HTTP 404/)
  assert.equal(urls.length, 1)
})

test('a binary that answers 503 installs once it recovers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch: answer, urls} = release({[`relcut-${BUILD}`]: 'good'})
  let failures = 2
  const fetch = async (url) => {
    if (failures-- <= 0) return answer(url)
    urls.push(url)
    return {ok: false, status: 503}
  }
  const bin = await install({dir, fetch})
  assert.equal(readFileSync(bin, 'utf8'), 'good')
  assert.equal(urls.length, 3)
})

test('a download that stalls times out and is tried again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const {fetch: answer} = release({[`relcut-${BUILD}`]: 'good'})
  let stalled = 0
  const fetch = (url, {signal}) => {
    if (stalled++) return answer(url)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  }
  await install({dir, fetch, timeout: 10})
  assert.ok(stalled > 1)
})

test('replaces a binary an earlier step changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const bin = join(dir, '1.2.3', BUILD, 'relcut')
  mkdirSync(join(bin, '..'), {recursive: true})
  writeFileSync(bin, 'tampered')
  const {fetch, urls} = release({[`relcut-${BUILD}`]: 'good'})
  assert.equal(await install({dir, fetch}), bin)
  assert.equal(readFileSync(bin, 'utf8'), 'good')
  assert.equal(urls.length, 1)
})

test('keeps a binary that matches without downloading it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const bin = join(dir, '1.2.3', BUILD, 'relcut')
  mkdirSync(join(bin, '..'), {recursive: true})
  writeFileSync(bin, 'good')
  const {fetch, urls} = release({})
  assert.equal(await install({dir, fetch}), bin)
  assert.deepEqual(urls, [])
})
