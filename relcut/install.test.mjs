import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {installRelcut, SHA256, target, VERSION} from './install.mjs'

test('target names the release asset', () => {
  assert.equal(target('linux', 'x64'), 'x86_64-unknown-linux-musl')
  assert.equal(target('linux', 'arm64'), 'aarch64-unknown-linux-musl')
  assert.equal(target('darwin', 'arm64'), 'aarch64-apple-darwin')
  assert.throws(() => target('win32', 'x64'), /no relcut build for win32 x64/)
  for (const build of ['x86_64-unknown-linux-musl', 'aarch64-unknown-linux-musl']) {
    assert.match(SHA256[build], /^[0-9a-f]{64}$/)
  }
})

const response = (body) => ({ok: true, status: 200, arrayBuffer: async () => Buffer.from(body)})

test('refuses a download that does not match the pinned hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  await assert.rejects(
    installRelcut({dir, platform: 'linux', arch: 'x64', fetch: async () => response('evil')}),
    /does not match its SHA-256/
  )
})

test('retries a failed download and names the URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const urls = []
  const fetch = async (url) => {
    urls.push(url)
    return {ok: false, status: 503}
  }
  await assert.rejects(installRelcut({dir, platform: 'linux', arch: 'x64', fetch}), /HTTP 503/)
  assert.equal(urls.length, 3)
  assert.equal(
    urls[0],
    `https://github.com/marcbachmann/relcut/releases/download/v${VERSION}/relcut-x86_64-unknown-linux-musl`
  )
})

test('replaces a binary an earlier step changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relcut-install.'))
  const bin = join(dir, VERSION, 'x86_64-unknown-linux-musl', 'relcut')
  mkdirSync(join(bin, '..'), {recursive: true})
  writeFileSync(bin, 'tampered')
  let fetched = false
  const fetch = async () => {
    fetched = true
    return response('evil')
  }
  await assert.rejects(installRelcut({dir, platform: 'linux', arch: 'x64', fetch}))
  assert.equal(fetched, true)
  assert.equal(readFileSync(bin, 'utf8'), 'tampered')
  assert.equal(statSync(bin).isFile(), true)
})
