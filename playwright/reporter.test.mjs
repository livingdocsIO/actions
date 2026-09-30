import assert from 'node:assert/strict'
import {existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import StreamReporter, {attemptName, slug} from './reporter.mjs'

function fakeTest(title = 'shows the publish panel') {
  return {
    id: '3f9c2a1b77aa00ff',
    title,
    titlePath: () => ['', 'chromium', 'document/publish.spec.js', 'publish', title],
    location: {file: 'tests/document/publish.spec.js', line: 42, column: 3},
    parent: {project: () => ({name: 'chromium'})},
    tags: ['@smoke'],
    annotations: [],
    expectedStatus: 'passed'
  }
}

function fakeResult(dir, overrides = {}) {
  const trace = path.join(dir, 'trace.zip')
  writeFileSync(trace, 'PK trace')
  return {
    retry: 1,
    status: 'failed',
    duration: 12400,
    startTime: new Date('2026-09-28T12:00:00Z'),
    workerIndex: 0,
    parallelIndex: 0,
    errors: [
      {
        message: '\u001b[31mexpect(locator).toBeVisible() failed\u001b[39m\n\nLocator: …',
        stack: 'at x',
        snippet: '> 42 |',
        location: {file: 'a', line: 42, column: 3}
      }
    ],
    stdout: ['log line\n', Buffer.from('buffered\n')],
    stderr: [],
    attachments: [
      {name: 'trace', contentType: 'application/zip', path: trace},
      {name: 'screenshot', contentType: 'image/png', body: Buffer.from('png')},
      {name: 'error-context', contentType: 'text/markdown', body: Buffer.from('# page')}
    ],
    ...overrides
  }
}

test('names attempts readably and uniquely', () => {
  assert.equal(slug('Document › Publish: shows / "panel"'), 'document-publish-shows-panel')
  assert.equal(
    attemptName({
      prefix: 'node24',
      project: 'Mobile Safari',
      title: 'publish shows the panel',
      testId: '3f9c2a1b77aa',
      retry: 2
    }),
    'node24-mobile-safari-publish-shows-the-panel-3f9c2a1b-retry2'
  )
  assert.equal(
    attemptName({prefix: '', project: '', title: 't', testId: 'abc', retry: 0}),
    't-abc-retry0'
  )
})

test('writes a failed attempt with its attachments, then marks it ready', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'reporter-'))
  const outbox = path.join(tmp, 'outbox')
  const reporter = new StreamReporter({dir: outbox, prefix: ''})
  reporter.onTestEnd(fakeTest(), fakeResult(tmp))

  const name = 'chromium-publish-shows-the-publish-panel-3f9c2a1b-retry1'
  assert.deepEqual(readdirSync(outbox).sort(), [name, `${name}.ready`])
  assert.deepEqual(readdirSync(path.join(outbox, name)).sort(), [
    'error-context.md',
    'result.json',
    'screenshot.png',
    'trace.zip'
  ])
  assert.equal(readFileSync(path.join(outbox, name, 'trace.zip'), 'utf8'), 'PK trace')

  const report = JSON.parse(readFileSync(path.join(outbox, name, 'result.json'), 'utf8'))
  assert.deepEqual(report.test.titlePath, [
    'document/publish.spec.js',
    'publish',
    'shows the publish panel'
  ])
  assert.equal(report.test.project, 'chromium')
  assert.equal(report.result.status, 'failed')
  assert.equal(report.result.retry, 1)
  assert.equal(report.result.stdout, 'log line\nbuffered\n')
  assert.match(report.result.errors[0].message, /toBeVisible/)
  assert.deepEqual(
    report.result.attachments.map((a) => a.file),
    ['trace.zip', 'screenshot.png', 'error-context.md']
  )
})

test('ignores passed and skipped attempts, and runs without an outbox', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'reporter-'))
  const outbox = path.join(tmp, 'outbox')
  const reporter = new StreamReporter({dir: outbox, prefix: ''})
  reporter.onTestEnd(fakeTest(), fakeResult(tmp, {status: 'passed'}))
  reporter.onTestEnd(fakeTest(), fakeResult(tmp, {status: 'skipped'}))
  assert.equal(existsSync(outbox), false)
  new StreamReporter({dir: undefined}).onTestEnd(fakeTest(), fakeResult(tmp))
})

test('keeps attachments with the same file name apart', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'reporter-'))
  const outbox = path.join(tmp, 'outbox')
  const a = path.join(tmp, 'a')
  const b = path.join(tmp, 'b')
  for (const d of [a, b]) {
    writeFileSync(`${d}.png`, d)
  }
  const reporter = new StreamReporter({dir: outbox, prefix: 'x'})
  reporter.onTestEnd(
    fakeTest('t'),
    fakeResult(tmp, {
      attachments: [
        {name: 'screenshot', contentType: 'image/png', path: `${a}.png`},
        {name: 'screenshot', contentType: 'image/png', body: Buffer.from('1')},
        {name: 'screenshot', contentType: 'image/png', body: Buffer.from('2')}
      ]
    })
  )
  const dir = readdirSync(outbox).find((f) => !f.endsWith('.ready'))
  assert.deepEqual(readdirSync(path.join(outbox, dir)).sort(), [
    'a.png',
    'result.json',
    'screenshot-1.png',
    'screenshot.png'
  ])
})

test('adds no link to an attempt the action answered without one, and stops waiting when none comes', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'reporter-'))
  const outbox = path.join(tmp, 'outbox')
  const reporter = new StreamReporter({dir: outbox, prefix: '', idle: 300})
  const answered = fakeResult(tmp)
  const unanswered = fakeResult(tmp, {retry: 2})
  reporter.onTestEnd(fakeTest(), answered)
  reporter.onTestEnd(fakeTest(), unanswered)
  writeFileSync(
    path.join(outbox, 'chromium-publish-shows-the-publish-panel-3f9c2a1b-retry1.link'),
    ''
  )
  const start = Date.now()
  await reporter.onEnd()
  assert.ok(Date.now() - start >= 300)
  assert.equal(answered.attachments.length, 3)
  assert.equal(unanswered.attachments.length, 3)
})
