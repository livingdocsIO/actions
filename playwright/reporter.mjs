// A Playwright reporter the playwright action hooks up through
// PLAYWRIGHT_STREAM_REPORTER. For every failed attempt it copies the attempt's
// attachments (trace, video, screenshots, …) into its own directory of
// PLAYWRIGHT_STREAM_DIR next to a result.json in the shape of Playwright's
// JSON reporter, then drops a `<name>.ready` marker for the action to zip and
// upload. It never uploads anything itself and needs no credentials.
//
// Listed before Playwright's own reporters, its onEnd waits for the action to
// answer each attempt with a `<name>.link` and adds the link as an attachment,
// which the list and line reporters then print below the attempt's trace.
import {copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

const failed = new Set(['failed', 'timedOut', 'interrupted'])

export function slug (value, max = 60) {
  return String(value)
    .normalize('NFKD')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, max)
    .replace(/-+$/, '')
}

// Artifact names are unique per workflow run, and every attempt has its own
// test id and retry; the prefix tells jobs apart that run the same tests.
export function attemptName ({prefix, project, title, testId, retry}) {
  const parts = [prefix, project, title].map((p) => slug(p ?? '', 50)).filter(Boolean)
  return [...parts, String(testId).slice(0, 8), `retry${retry}`].join('-')
}

const extensions = {
  'application/zip': '.zip',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'video/webm': '.webm',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'text/html': '.html'
}

function fileName (attachment, used) {
  const base = attachment.path
    ? path.basename(attachment.path)
    : `${slug(attachment.name) || 'attachment'}${extensions[attachment.contentType] ?? ''}`
  let name = base
  for (let i = 1; used.has(name); i++) name = `${path.parse(base).name}-${i}${path.parse(base).ext}`
  used.add(name)
  return name
}

const text = (chunks) => chunks.map((c) => (typeof c === 'string' ? c : Buffer.from(c).toString('utf8'))).join('')

// titlePath() starts with the root suite ('') and the project; the rest is
// file, describe blocks and title, as Playwright's list reporter prints them.
export function testPath (test) {
  const project = test.parent?.project?.()?.name ?? ''
  let titles = test.titlePath()
  if (titles[0] === '') titles = titles.slice(1)
  if (project && titles[0] === project) titles = titles.slice(1)
  return titles
}

export function resultJson (test, result, attachments) {
  return {
    test: {
      id: test.id,
      title: test.title,
      titlePath: testPath(test),
      location: test.location,
      project: test.parent?.project?.()?.name ?? '',
      tags: test.tags ?? [],
      annotations: test.annotations ?? [],
      expectedStatus: test.expectedStatus
    },
    result: {
      retry: result.retry,
      status: result.status,
      duration: result.duration,
      startTime: result.startTime,
      workerIndex: result.workerIndex,
      parallelIndex: result.parallelIndex,
      errors: (result.errors ?? []).map((e) => ({
        message: e.message,
        stack: e.stack,
        snippet: e.snippet,
        location: e.location,
        value: e.value
      })),
      stdout: text(result.stdout ?? []),
      stderr: text(result.stderr ?? []),
      attachments
    }
  }
}

export default class StreamReporter {
  constructor (options = {}) {
    this.dir = options.dir ?? process.env.PLAYWRIGHT_STREAM_DIR
    this.prefix = options.prefix ?? process.env.PLAYWRIGHT_STREAM_PREFIX ?? ''
    this.idle = options.idle ?? 60000
    this.pending = new Map()
  }

  printsToStdio () {
    return false
  }

  onTestEnd (test, result) {
    if (!this.dir || !failed.has(result.status)) return
    try {
      this.pending.set(this.write(test, result), result)
    } catch (err) {
      console.error(`playwright stream reporter: ${err.message}`)
    }
  }

  // Gives up once no answer arrived for `idle` ms, e.g. outside the action.
  async onEnd () {
    let deadline = Date.now() + this.idle
    while (this.pending.size && Date.now() < deadline) {
      for (const [name, result] of this.pending) {
        const file = path.join(this.dir, `${name}.link`)
        if (!existsSync(file)) continue
        this.pending.delete(name)
        deadline = Date.now() + this.idle
        const link = readFileSync(file, 'utf8').trim()
        if (link) result.attachments.push({name: 'Playwright Viewer', contentType: 'text/plain', body: Buffer.from(link)})
      }
      if (this.pending.size) await sleep(200)
    }
  }

  // Synchronous on purpose: Playwright does not await onTestEnd, and the
  // marker must only appear once every file is in place.
  write (test, result) {
    const name = attemptName({
      prefix: this.prefix,
      project: test.parent?.project?.()?.name,
      title: testPath(test).slice(-2).join(' '),
      testId: test.id,
      retry: result.retry
    })
    const dir = path.join(this.dir, name)
    mkdirSync(dir, {recursive: true})
    const used = new Set(['result.json'])
    const attachments = []
    for (const attachment of result.attachments ?? []) {
      if (!attachment.path && attachment.body === undefined) continue
      const file = fileName(attachment, used)
      if (attachment.path) copyFileSync(attachment.path, path.join(dir, file))
      else writeFileSync(path.join(dir, file), attachment.body)
      attachments.push({name: attachment.name, contentType: attachment.contentType, file})
    }
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify(resultJson(test, result, attachments), null, 2))
    writeFileSync(path.join(this.dir, `.${name}.ready`), '')
    renameSync(path.join(this.dir, `.${name}.ready`), path.join(this.dir, `${name}.ready`))
    return name
  }
}
