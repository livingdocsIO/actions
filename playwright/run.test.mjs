import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {inflateRawSync} from 'node:zlib'
import StreamReporter from './reporter.mjs'
import {
  Outbox,
  childEnv,
  config,
  containerCommand,
  containerOutbox,
  containerReporter,
  describe,
  reporterPath,
  scriptCommand,
  summary
} from './run.mjs'
import {zipDirectory} from './zip.mjs'

const secrets = {
  ACTIONS_RUNTIME_TOKEN: 'runtime',
  ACTIONS_RESULTS_URL: 'https://results',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc',
  ACTIONS_CACHE_URL: 'https://cache',
  INPUT_ENV: 'SECRET=1'
}

function env(inputs = {}, extra = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'playwright-action-'))
  const e = {
    GITHUB_WORKSPACE: tmp,
    RUNNER_TEMP: path.join(tmp, 'temp'),
    RUNNER_TOOL_CACHE: path.join(tmp, 'tools'),
    GITHUB_ACTION: 'tests',
    GITHUB_REPOSITORY: 'acme/web',
    GITHUB_RUN_ID: '42',
    GITHUB_SERVER_URL: 'https://github.com',
    PATH: '/usr/bin',
    ...secrets,
    ...extra
  }
  for (const [k, v] of Object.entries(inputs)) e[`INPUT_${k.toUpperCase()}`] = v
  return e
}

// Reads a stored (uncompressed) or deflated zip back into {name: content}.
function unzip(file) {
  const buf = readFileSync(file)
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = buf.readUInt16LE(end + 10)
  let at = buf.readUInt32LE(end + 16)
  const out = {}
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(at + 10)
    const size = buf.readUInt32LE(at + 20)
    const nameLength = buf.readUInt16LE(at + 28)
    const extra = buf.readUInt16LE(at + 30)
    const comment = buf.readUInt16LE(at + 32)
    const offset = buf.readUInt32LE(at + 42)
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString()
    const localName = buf.readUInt16LE(offset + 26)
    const localExtra = buf.readUInt16LE(offset + 28)
    const data = buf.subarray(
      offset + 30 + localName + localExtra,
      offset + 30 + localName + localExtra + size
    )
    out[name] = (method === 8 ? inflateRawSync(data) : data).toString()
    at += 46 + nameLength + extra + comment
  }
  return out
}

test('a re-run prefixes the artifact names with its attempt', () => {
  assert.equal(config(env({run: 'x', prefix: 'node24'})).prefix, 'node24')
  assert.equal(
    config(env({run: 'x', prefix: 'node24'}, {GITHUB_RUN_ATTEMPT: '1'})).prefix,
    'node24'
  )
  assert.equal(
    config(env({run: 'x', prefix: 'node24'}, {GITHUB_RUN_ATTEMPT: '2'})).prefix,
    'node24-attempt2'
  )
  assert.equal(config(env({run: 'x'}, {GITHUB_RUN_ATTEMPT: '3'})).prefix, 'attempt3')
})

test('needs exactly one of run and image', () => {
  assert.throws(() => config(env({})), /either run/)
  assert.throws(() => config(env({run: 'x', image: 'y'})), /either run/)
  assert.equal(config(env({run: 'npx playwright test'})).mode, 'script')
  assert.equal(config(env({image: 'mcr.microsoft.com/playwright:v1.63.0'})).mode, 'container')
})

test('the tests never see the runner credentials or the inputs', () => {
  const clean = childEnv({
    ...secrets,
    GITHUB_TOKEN_NOT_SET: undefined,
    HOME: '/home/runner',
    GITHUB_SHA: 'abc'
  })
  assert.deepEqual(Object.keys(clean).sort(), ['GITHUB_SHA', 'GITHUB_TOKEN_NOT_SET', 'HOME'])
})

test('script mode hooks up the reporter and the tool cache browsers', () => {
  const e = env({
    run: 'npx playwright test --shard=1/3',
    'working-directory': 'e2e',
    prefix: 'node24'
  })
  const cfg = config(e)
  const cmd = scriptCommand(cfg, e, '/tools/playwright/1.63.0/x64')
  assert.deepEqual(
    [cmd.command, ...cmd.args],
    ['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', 'npx playwright test --shard=1/3']
  )
  assert.equal(cmd.options.cwd, path.join(e.GITHUB_WORKSPACE, 'e2e'))
  assert.equal(cmd.options.env.PLAYWRIGHT_STREAM_REPORTER, reporterPath)
  assert.equal(cmd.options.env.PLAYWRIGHT_STREAM_DIR, cfg.outbox)
  assert.equal(cmd.options.env.PLAYWRIGHT_STREAM_PREFIX, 'node24')
  assert.equal(cmd.options.env.PLAYWRIGHT_BROWSERS_PATH, '/tools/playwright/1.63.0/x64')
  for (const key of Object.keys(secrets)) assert.equal(cmd.options.env[key], undefined, key)
})

test('container mode mounts the outbox and reporter and passes only the configured env', () => {
  const e = env({
    image: 'editor-playwright:sha',
    name: 'playwright',
    env: 'WORKERS=2\nNODE_EXTRA_CA_CERTS=/certs/ca.pem',
    volumes: '/tmp/certs:/certs:ro',
    command: 'npm run test:ci -- --shard=2/3'
  })
  const cfg = config(e)
  const cmd = containerCommand(cfg, e, ['bridge', 'github_network_abc'])
  const args = cmd.args.join(' ')
  assert.equal(cmd.command, 'docker')
  assert.match(args, /^run --quiet --rm --network github_network_abc --network-alias playwright /)
  assert.ok(cmd.args.includes(`${cfg.outbox}:${containerOutbox}`))
  assert.ok(cmd.args.includes(`${reporterPath}:${containerReporter}:ro`))
  assert.ok(cmd.args.includes('/tmp/certs:/certs:ro'))
  assert.match(args, /editor-playwright:sha npm run test:ci -- --shard=2\/3$/)
  assert.equal(cmd.options.env.WORKERS, '2')
  assert.equal(cmd.options.env.PLAYWRIGHT_STREAM_DIR, containerOutbox)
  assert.equal(cmd.options.env.PLAYWRIGHT_STREAM_REPORTER, containerReporter)
  for (const key of Object.keys(secrets)) assert.equal(cmd.options.env[key], undefined, key)
  const passed = cmd.args.filter((_, i) => cmd.args[i - 1] === '--env')
  assert.deepEqual(passed, [
    'WORKERS',
    'NODE_EXTRA_CA_CERTS',
    'PLAYWRIGHT_STREAM_REPORTER',
    'PLAYWRIGHT_STREAM_DIR',
    'PLAYWRIGHT_STREAM_PREFIX'
  ])
})

test('zips a directory with stored entries', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'zip-'))
  mkdirSync(path.join(tmp, 'in', 'nested'), {recursive: true})
  writeFileSync(path.join(tmp, 'in', 'result.json'), '{"a":1}')
  writeFileSync(path.join(tmp, 'in', 'nested', 'trace.zip'), 'PK\u0003\u0004 trace')
  writeFileSync(path.join(tmp, 'in', 'empty.txt'), '')
  const files = await zipDirectory(path.join(tmp, 'in'), path.join(tmp, 'out.zip'))
  assert.deepEqual(files, ['empty.txt', 'nested/trace.zip', 'result.json'])
  assert.deepEqual(unzip(path.join(tmp, 'out.zip')), {
    'empty.txt': '',
    'nested/trace.zip': 'PK\u0003\u0004 trace',
    'result.json': '{"a":1}'
  })
})

test('uploads each ready attempt once as a zip, logs its link and summarizes', async () => {
  const e = env({run: 'x', 'viewer-url': 'https://traces.example.com/'})
  const cfg = config(e)
  const uploads = []
  const logs = []
  const outbox = new Outbox(
    cfg,
    async ({file, name}) => {
      uploads.push({name, entries: unzip(file)})
      return {id: String(100 + uploads.length), size: 10}
    },
    (line) => logs.push(line)
  )

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'attempt-'))
  const trace = path.join(tmp, 'trace.zip')
  writeFileSync(trace, 'PK trace')
  const reporter = new StreamReporter({dir: cfg.outbox})
  const result = {
    retry: 0,
    status: 'timedOut',
    duration: 30000,
    errors: [{message: '\u001b[31mTest timeout of 30000ms exceeded.\u001b[39m'}],
    stdout: [],
    stderr: [],
    attachments: [{name: 'trace', contentType: 'application/zip', path: trace}]
  }
  reporter.onTestEnd(
    {
      id: 'deadbeefcafe',
      title: 'pays with a saved card',
      titlePath: () => ['', 'chromium', 'checkout.spec.js', 'checkout', 'pays with a saved card'],
      location: {file: 'checkout.spec.js', line: 7, column: 1},
      parent: {project: () => ({name: 'chromium'})}
    },
    result
  )

  await outbox.sweep()
  await outbox.sweep()
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].name, 'chromium-checkout-pays-with-a-saved-card-deadbeef-retry0')
  assert.ok(outbox.done.has(uploads[0].name), 'done is what the no-attempt notice is decided on')
  assert.deepEqual(Object.keys(uploads[0].entries).sort(), ['result.json', 'trace.zip'])
  assert.equal(logs.length, 1)
  assert.match(
    logs[0],
    /^\u001b\[31m✘ \[chromium\] checkout\.spec\.js › checkout › pays with a saved card\u001b\[39m\n/
  )
  assert.match(logs[0], /Test timeout of 30000ms exceeded\./)
  assert.match(
    logs[0],
    /https:\/\/traces\.example\.com\/acme\/web\/actions\/runs\/42\/artifacts\/101$/
  )

  await reporter.onEnd()
  assert.deepEqual(
    result.attachments.slice(1).map((a) => [a.name, a.contentType, a.body.toString()]),
    [
      [
        'Playwright Viewer',
        'text/plain',
        'https://traces.example.com/acme/web/actions/runs/42/artifacts/101'
      ]
    ]
  )

  const table = summary(cfg.title, outbox.uploaded)
  assert.match(
    table,
    /\| checkout\.spec\.js › checkout › pays with a saved card \| chromium \| 0 \| timedOut \| Test timeout of 30000ms exceeded\. \| \[View Traces\]\(https:\/\/traces\.example\.com\/acme\/web\/actions\/runs\/42\/artifacts\/101\) · \[Download\]\(https:\/\/github\.com\/acme\/web\/actions\/runs\/42\/artifacts\/101\) \|/
  )
})

test('links to GitHub without a viewer, and retries failed uploads up to three times', async () => {
  const cfg = config(env({run: 'x'}))
  let calls = 0
  const logs = []
  const outbox = new Outbox(
    cfg,
    async () => {
      calls++
      if (calls < 2) throw new Error('503')
      return {id: '7', size: 1}
    },
    (line) => logs.push(line)
  )
  mkdirSync(path.join(cfg.outbox, 'a-retry0'))
  writeFileSync(path.join(cfg.outbox, 'a-retry0', 'result.json'), '{}')
  writeFileSync(path.join(cfg.outbox, 'a-retry0.ready'), '')
  await outbox.sweep()
  await outbox.sweep()
  assert.equal(calls, 2)
  assert.match(logs[0], /uploading a-retry0 failed: 503/)
  assert.equal(
    readFileSync(path.join(cfg.outbox, 'a-retry0.link'), 'utf8'),
    'https://github.com/acme/web/actions/runs/42/artifacts/7'
  )
  assert.match(
    summary(cfg.title, outbox.uploaded),
    /\| \[Download\]\(https:\/\/github\.com\/acme\/web\/actions\/runs\/42\/artifacts\/7\) \|/
  )
  assert.match(logs[1], /https:\/\/github\.com\/acme\/web\/actions\/runs\/42\/artifacts\/7$/)
})

test('uploads at most max-artifacts attempts and answers the others without a link', async () => {
  const cfg = config(env({run: 'x', 'max-artifacts': '2'}))
  cfg.summary = path.join(cfg.workspace, 'summary.md')
  const uploads = []
  const logs = []
  const outbox = new Outbox(
    cfg,
    async ({name}) => {
      uploads.push(name)
      if (uploads.length === 1) throw new Error('503')
      return {id: '7', size: 1}
    },
    (line) => logs.push(line)
  )
  for (const name of ['a', 'b', 'c', 'd']) {
    mkdirSync(path.join(cfg.outbox, name))
    writeFileSync(path.join(cfg.outbox, `${name}.ready`), '')
  }
  await outbox.sweep()
  await outbox.sweep()
  assert.deepEqual(uploads, ['a', 'b', 'c'], 'a failed upload does not use up the limit')
  for (const name of ['a', 'd'])
    assert.equal(readFileSync(path.join(cfg.outbox, `${name}.link`), 'utf8'), '')
  assert.equal(logs.filter((l) => l.includes('max-artifacts')).length, 1)
  outbox.writeSummary()
  assert.match(readFileSync(cfg.summary, 'utf8'), /\n\n2 more failed attempts were not uploaded/)
})

test('max-artifacts defaults to 100 and has to be a positive integer', () => {
  assert.equal(config(env({run: 'x'})).maxArtifacts, 100)
  for (const value of ['0', '-1', '1.5', 'many'])
    assert.throws(() => config(env({run: 'x', 'max-artifacts': value})), /max-artifacts/)
})

test('describes an attempt from its result.json', () => {
  const attempt = describe(
    {
      test: {
        titlePath: ['a.spec.js', 'works'],
        project: 'firefox',
        location: {file: 'a.spec.js', line: 3}
      },
      result: {
        retry: 2,
        status: 'failed',
        errors: [{message: '\n\u001b[2mError:\u001b[22m boom\nstack'}]
      }
    },
    'name'
  )
  assert.equal(attempt.label, '[firefox] a.spec.js › works · retry 2')
  assert.equal(attempt.error, 'Error: boom')
  assert.equal(attempt.location, 'a.spec.js:3')
})

test('the action metadata holds no expressions, which the runner would evaluate when loading it', () => {
  assert.doesNotMatch(readFileSync(new URL('./action.yml', import.meta.url), 'utf8'), /\$\{\{/)
})
