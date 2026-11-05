import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, readlinkSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {
  compareVersions,
  download,
  install,
  installNpm,
  ltsMajor,
  npmSpec,
  parseSpec,
  PC_VARIANT,
  resolve,
  selectBuild,
  versionFromFile
} from './install.mjs'

const official = [
  {version: 'v26.1.0', date: '2026-09-01', lts: false, files: ['linux-x64', 'linux-arm64']},
  {version: 'v24.21.0', date: '2026-09-10', lts: 'Krypton', files: ['linux-x64', 'linux-arm64']},
  {version: 'v24.20.0', date: '2026-08-01', lts: 'Krypton', files: ['linux-x64', 'linux-arm64']},
  {version: 'v22.30.0', date: '2026-09-10', lts: 'Jod', files: ['linux-x64', 'linux-arm64']},
  {version: 'v20.19.0', date: '2026-03-01', lts: 'Iron', files: ['linux-x64']}
]
const pc = [
  {version: 'v24.21.0', date: '2026-09-11', lts: 'Krypton', files: [`linux-${PC_VARIANT}`]},
  {version: 'v22.1.0', date: '2024-05-01', lts: false, files: [`linux-${PC_VARIANT}`]}
]

function cache() {
  const dir = mkdtempSync(join(tmpdir(), 'setup-node-test.'))
  writeFileSync(join(dir, 'index-x64.json'), JSON.stringify(official))
  writeFileSync(join(dir, 'index-arm64.json'), JSON.stringify(official))
  writeFileSync(join(dir, `index-${PC_VARIANT}.json`), JSON.stringify(pc))
  return dir
}

test('versionFromFile reads .nvmrc, .tool-versions and package.json', () => {
  assert.equal(versionFromFile('.nvmrc', '# pinned\n\n  v24.1 # comment\n22\n'), 'v24.1')
  assert.equal(versionFromFile('.tool-versions', 'python 3.13\nnodejs 24.21.0\n'), '24.21.0')
  assert.equal(versionFromFile('package.json', '{"engines":{"node":"^24.1.0"}}'), '24')
  assert.equal(
    versionFromFile('package.json', '{"volta":{"node":"22.x"},"engines":{"node":"20"}}'),
    '22'
  )
  const devEngines = {
    devEngines: {runtime: [{name: 'bun'}, {name: 'node', version: '~24.1.2'}]},
    volta: {node: '20'}
  }
  assert.equal(versionFromFile('package.json', JSON.stringify(devEngines)), '24.1')
  assert.equal(versionFromFile('.node-version', '=24.21.0'), '24.21.0')
  assert.throws(
    () => versionFromFile('package.json', '{"engines":{"node":">=20"}}'),
    /names no single version/
  )
  assert.throws(() => versionFromFile('.nvmrc', '# nothing\n'), /names no single version/)
})

test('parseSpec normalizes aliases and the -pc suffix', () => {
  assert.deepEqual(parseSpec(''), {spec: 'lts-0', pointerCompression: 'auto'})
  assert.deepEqual(parseSpec('LTS/*'), {spec: 'lts-0', pointerCompression: 'false'})
  assert.deepEqual(parseSpec('V24-PC'), {spec: '24', pointerCompression: 'true'})
  assert.deepEqual(parseSpec('lts-1-pc'), {spec: 'lts-1', pointerCompression: 'true'})
  assert.deepEqual(parseSpec('current'), {spec: 'latest', pointerCompression: 'false'})
})

test('ltsMajor and resolve pick the newest match', () => {
  assert.equal(ltsMajor(official, 0), 24)
  assert.equal(ltsMajor(official, 2), 20)
  assert.equal(ltsMajor(official, 3), undefined)
  assert.equal(resolve(official, 'x64', '24'), '24.21.0')
  assert.equal(resolve(official, 'x64', '24.20'), '24.20.0')
  assert.equal(resolve(official, 'x64', '2'), undefined)
  assert.equal(resolve(official, 'x64', 'lts/krypton'), '24.21.0')
  assert.equal(resolve(official, 'arm64', '20'), undefined)
  assert.equal(resolve(official, 'x64', 'latest'), '26.1.0')
})

test('selectBuild prefers pointer compression only for the default', async () => {
  const trusted = cache()
  const opts = {arch: 'x64', trusted, temp: trusted, now: Date.parse('2026-10-14')}
  assert.deepEqual(await selectBuild({...opts, nodeVersion: ''}), {
    version: '24.21.0',
    variant: PC_VARIANT
  })
  assert.deepEqual(await selectBuild({...opts, nodeVersion: 'lts'}), {
    version: '24.21.0',
    variant: 'x64'
  })
  assert.deepEqual(await selectBuild({...opts, nodeVersion: 'lts-1'}), {
    version: '22.30.0',
    variant: 'x64'
  })
  assert.deepEqual(await selectBuild({...opts, nodeVersion: '24-pc'}), {
    version: '24.21.0',
    variant: PC_VARIANT
  })
  assert.deepEqual(await selectBuild({...opts, arch: 'arm64', nodeVersion: ''}), {
    version: '24.21.0',
    variant: 'arm64'
  })
  await assert.rejects(
    selectBuild({...opts, nodeVersion: 'lts-1-pc'}),
    /is 22.1.0, newer releases up to 22.30.0 have had none for 34 days/
  )
  await assert.rejects(selectBuild({...opts, nodeVersion: 'lts-5'}), /there is no LTS line 'lts-5'/)
  await assert.rejects(selectBuild({...opts, nodeVersion: '19'}), /no linux-x64 build matches '19'/)
  await assert.rejects(selectBuild({...opts, arch: 'arm64', nodeVersion: '24-pc'}), /x64 only/)
})

test('selectBuild waits for a pointer-compression build still on its way', async () => {
  const trusted = cache()
  const released = {version: 'v24.22.0', date: '2026-10-13', lts: 'Krypton', files: ['linux-x64']}
  writeFileSync(join(trusted, 'index-x64.json'), JSON.stringify([released, ...official]))
  const opts = {arch: 'x64', trusted, temp: trusted, nodeVersion: '24-pc'}
  assert.deepEqual(await selectBuild({...opts, now: Date.parse('2026-10-14')}), {
    version: '24.21.0',
    variant: PC_VARIANT
  })
  assert.deepEqual(await selectBuild({...opts, nodeVersion: '24'}), {
    version: '24.22.0',
    variant: 'x64'
  })
  await assert.rejects(
    selectBuild({...opts, now: Date.parse('2026-10-28')}),
    /is 24.21.0, newer releases up to 24.22.0 have had none for 15 days/
  )
})

test('install takes a complete build from the host cache', async () => {
  const trusted = cache()
  const dir = join(trusted, 'node', '24.21.0', 'x64')
  mkdirSync(dir, {recursive: true})
  writeFileSync(`${dir}.complete`, '')
  writeFileSync(join(trusted, '.nvmrc'), 'lts/krypton\n')
  const env = {NODE_CACHE_DIR: trusted, RUNNER_TEMP: trusted, GITHUB_WORKSPACE: trusted}
  const node = await install({nodeVersion: '', nodeVersionFile: '.nvmrc', env})
  assert.deepEqual(node, {bin: join(dir, 'bin'), version: 'v24.21.0', pointerCompression: false})
  await assert.rejects(
    install({nodeVersionFile: 'missing', env}),
    /node-version-file missing does not exist/
  )
})

test('compareVersions orders by major, minor and patch', () => {
  assert.equal(compareVersions('11.19.1', '11.21.0'), -1)
  assert.equal(compareVersions('v11.21.0', '11.21.0'), 0)
  assert.equal(compareVersions('12.0.0', '11.21.0'), 1)
  assert.equal(compareVersions('11.21.1-pre.0', '11.21.0'), 1)
})

test('npmSpec raises an older npm on node 24 and 26 and honors npm-version', () => {
  assert.equal(npmSpec({nodeVersion: 'v24.21.0', bundled: '11.19.0'}), '11.21.0')
  assert.equal(npmSpec({nodeVersion: 'v26.10.0', bundled: '11.19.1'}), '11.21.0')
  assert.equal(npmSpec({nodeVersion: 'v24.21.0', bundled: '11.21.0'}), undefined)
  assert.equal(npmSpec({nodeVersion: 'v26.12.0', bundled: '12.1.0'}), undefined)
  assert.equal(npmSpec({nodeVersion: 'v22.30.0', bundled: '10.9.4'}), undefined)
  assert.equal(
    npmSpec({npmVersion: 'v10.9.0', nodeVersion: 'v24.21.0', bundled: '11.19.0'}),
    '10.9.0'
  )
  assert.equal(
    npmSpec({npmVersion: '11.19.0', nodeVersion: 'v24.21.0', bundled: '11.19.0'}),
    undefined
  )
  assert.equal(
    npmSpec({npmVersion: 'latest', nodeVersion: 'v22.30.0', bundled: '10.9.4'}),
    'latest'
  )
})

test('installNpm links npm and npx from the host cache', async () => {
  const trusted = cache()
  const nodeDir = join(trusted, 'node', '24.21.0', 'x64')
  mkdirSync(join(nodeDir, 'lib', 'node_modules', 'npm'), {recursive: true})
  const bundled = (version) =>
    writeFileSync(
      join(nodeDir, 'lib', 'node_modules', 'npm', 'package.json'),
      JSON.stringify({version})
    )
  const npmDir = join(trusted, 'npm', '11.21.0')
  mkdirSync(join(npmDir, 'bin'), {recursive: true})
  writeFileSync(`${npmDir}.complete`, '')
  const env = {NODE_CACHE_DIR: trusted, RUNNER_TEMP: trusted}
  const node = {bin: join(nodeDir, 'bin'), version: 'v24.21.0'}

  bundled('11.19.0')
  const npm = await installNpm({node, env})
  assert.deepEqual(npm, {bin: join(trusted, 'npm', '11.21.0-bin'), version: '11.21.0'})
  assert.equal(readlinkSync(join(npm.bin, 'npm')), join(npmDir, 'bin', 'npm-cli.js'))
  assert.equal(readlinkSync(join(npm.bin, 'npx')), join(npmDir, 'bin', 'npx-cli.js'))
  assert.deepEqual(await installNpm({node, env}), npm)

  bundled('11.22.0')
  assert.equal(await installNpm({node, env}), undefined)
  assert.deepEqual(await installNpm({npmVersion: '11.21.0', node, env}), npm)
})

const FILE = 'https://example.test/file'
const answers = (...list) => {
  const seen = []
  const fetch = async (url) => {
    seen.push(url)
    const answer = list.shift()
    if (answer instanceof Error) throw answer
    if (answer === 200) return {ok: true, status: 200, arrayBuffer: async () => Buffer.from('body')}
    return {ok: false, status: answer}
  }
  return {fetch, seen}
}
const recordWaits = () => {
  const waits = []
  return {waits, wait: async (ms) => waits.push(ms)}
}

test('download waits longer before each attempt and names the URL and last status', async () => {
  const {fetch, seen} = answers(503, 502, 504, 500, 504)
  const {waits, wait} = recordWaits()
  await assert.rejects(
    download(FILE, 1000, {fetch, wait}),
    /^Error: downloading https:\/\/example\.test\/file failed: HTTP 504$/
  )
  assert.deepEqual(waits, [1000, 2000, 4000, 8000])
  assert.equal(seen.length, 5)
})

test('download returns the body once a 503 recovers', async () => {
  const {fetch, seen} = answers(503, 200)
  const {waits, wait} = recordWaits()
  assert.equal((await download(FILE, 1000, {fetch, wait})).toString(), 'body')
  assert.deepEqual(waits, [1000])
  assert.equal(seen.length, 2)
})

test('download retries a 429 and a network error', async () => {
  const {fetch, seen} = answers(
    429,
    new TypeError('fetch failed', {cause: new Error('ECONNRESET')}),
    200
  )
  const {waits, wait} = recordWaits()
  assert.equal((await download(FILE, 1000, {fetch, wait})).toString(), 'body')
  assert.deepEqual(waits, [1000, 2000])
  assert.equal(seen.length, 3)
})

test('download names the cause of a network error', async () => {
  const {fetch} = answers(new TypeError('fetch failed', {cause: new Error('ECONNRESET')}))
  await assert.rejects(
    download(FILE, 1000, {fetch, attempts: 1}),
    /downloading https:\/\/example\.test\/file failed: ECONNRESET/
  )
})

for (const status of [400, 401, 403, 404, 410]) {
  test(`download fails at once on a ${status}`, async () => {
    const {fetch, seen} = answers(status)
    const {waits, wait} = recordWaits()
    await assert.rejects(download(FILE, 1000, {fetch, wait}), new RegExp(`failed: HTTP ${status}$`))
    assert.deepEqual(waits, [])
    assert.equal(seen.length, 1)
  })
}

test('download times out a real response whose body stalls, then tries again', async (t) => {
  let requests = 0
  const server = createServer((req, res) => {
    if (requests++ === 0) {
      res.writeHead(200, {'content-length': '4'})
      res.write('bo')
    } else {
      res.end('body')
    }
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const {waits, wait} = recordWaits()
  const url = `http://127.0.0.1:${server.address().port}/`
  assert.equal((await download(url, 200, {wait})).toString(), 'body')
  assert.equal(requests, 2)
  assert.deepEqual(waits, [1000])
})
