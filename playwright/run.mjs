import {spawnSync} from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildRun, input, pickJobNetwork} from '../container/args.mjs'
import {zipDirectory} from './zip.mjs'

export const reporterPath = fileURLToPath(new URL('./reporter.mjs', import.meta.url))
export const containerOutbox = '/playwright-outbox'
export const containerReporter = '/playwright-reporter.mjs'

// Test code must never see the runner's credentials or the action's inputs.
export function childEnv(env) {
  const clean = {}
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('INPUT_')) continue
    if (
      /^ACTIONS_(RUNTIME_TOKEN|RUNTIME_URL|RESULTS_URL|CACHE_URL|ID_TOKEN_REQUEST_TOKEN|ID_TOKEN_REQUEST_URL)$/.test(
        key
      )
    )
      continue
    clean[key] = value
  }
  return clean
}

export function config(env = process.env) {
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd()
  const retention = Number(input('retention-days', env) || 0)
  if (!Number.isFinite(retention) || retention < 0)
    throw new Error(`retention-days must be a number, got ${input('retention-days', env)}`)
  const maxArtifacts = Number(input('max-artifacts', env) || 100)
  if (!Number.isInteger(maxArtifacts) || maxArtifacts < 1)
    throw new Error(`max-artifacts must be a positive integer, got ${input('max-artifacts', env)}`)
  const run = input('run', env)
  const image = input('image', env)
  if (!run === !image)
    throw new Error('Set either run, for a command on the runner, or image, for a container')
  const temp = env.RUNNER_TEMP ?? os.tmpdir()
  return {
    workspace,
    mode: run ? 'script' : 'container',
    run,
    shell: input('shell', env) || 'bash',
    workingDirectory: path.resolve(workspace, input('working-directory', env) || '.'),
    browsers: input('browsers', env),
    container: Object.fromEntries(
      ['image', 'name', 'network', 'volumes', 'env', 'options', 'command'].map((n) => [
        n,
        input(n, env)
      ])
    ),
    // A re-run keeps the run id, and artifact names are unique per run.
    prefix: [
      input('prefix', env),
      Number(env.GITHUB_RUN_ATTEMPT) > 1 ? `attempt${env.GITHUB_RUN_ATTEMPT}` : ''
    ]
      .filter(Boolean)
      .join('-'),
    retentionDays: retention,
    maxArtifacts,
    viewerUrl: input('viewer-url', env).replace(/\/+$/, ''),
    title: input('title', env) || 'Playwright failures',
    outbox: path.join(temp, `playwright-${env.GITHUB_ACTION ?? 'outbox'}`),
    repository: env.GITHUB_REPOSITORY ?? '',
    runUrl: `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    runPath: `/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    toolCache: env.RUNNER_TOOL_CACHE ?? path.join(temp, 'tool-cache'),
    summary: env.GITHUB_STEP_SUMMARY
  }
}

export function artifactLinks(cfg, id) {
  return {
    download: `${cfg.runUrl}/artifacts/${id}`,
    view: cfg.viewerUrl ? `${cfg.viewerUrl}${cfg.runPath}/artifacts/${id}` : ''
  }
}

export function playwrightVersion(cwd, env) {
  const res = spawnSync('npx', ['--no-install', 'playwright', '--version'], {
    cwd,
    env,
    encoding: 'utf8'
  })
  const match = /(\d+\.\d+\.\d+\S*)/.exec(res.stdout ?? '')
  if (res.status !== 0 || !match)
    throw new Error(`npx playwright --version failed in ${cwd}; is @playwright/test installed?`)
  return match[1]
}

export function installBrowsers(cfg, env, log = console.log) {
  if (!cfg.browsers) return null
  const version = playwrightVersion(cfg.workingDirectory, env)
  const dir = path.join(cfg.toolCache, 'playwright', version, os.arch())
  const done = path.join(dir, '.complete')
  if (existsSync(done)) {
    log(`playwright: browsers of ${version} from the tool cache`)
    return dir
  }
  log(`playwright: installing ${cfg.browsers} for ${version} into the tool cache`)
  const res = spawnSync(
    'npx',
    ['--no-install', 'playwright', 'install', ...cfg.browsers.split(/[\s,]+/).filter(Boolean)],
    {
      cwd: cfg.workingDirectory,
      env: {...env, PLAYWRIGHT_BROWSERS_PATH: dir},
      stdio: 'inherit'
    }
  )
  if (res.status !== 0) throw new Error(`playwright install exited with ${res.status}`)
  writeFileSync(done, `${new Date().toISOString()}\n`)
  return dir
}

export function scriptCommand(cfg, env, browsersPath) {
  const childenv = {
    ...childEnv(env),
    PLAYWRIGHT_STREAM_REPORTER: reporterPath,
    PLAYWRIGHT_STREAM_DIR: cfg.outbox,
    PLAYWRIGHT_STREAM_PREFIX: cfg.prefix
  }
  if (browsersPath) childenv.PLAYWRIGHT_BROWSERS_PATH = browsersPath
  const shell =
    cfg.shell === 'bash'
      ? ['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c']
      : [cfg.shell, '-c']
  return {
    command: shell[0],
    args: [...shell.slice(1), cfg.run],
    options: {cwd: cfg.workingDirectory, env: childenv}
  }
}

export function containerCommand(cfg, env, networks = []) {
  const inputs = {...cfg.container, detach: 'false'}
  if (!inputs.network) inputs.network = pickJobNetwork(networks)
  const extra = [
    `PLAYWRIGHT_STREAM_REPORTER=${containerReporter}`,
    `PLAYWRIGHT_STREAM_DIR=${containerOutbox}`,
    `PLAYWRIGHT_STREAM_PREFIX=${cfg.prefix}`
  ]
  inputs.env = [inputs.env, ...extra].filter(Boolean).join('\n')
  inputs.volumes = [
    inputs.volumes,
    `${cfg.outbox}:${containerOutbox}`,
    `${reporterPath}:${containerReporter}:ro`
  ]
    .filter(Boolean)
    .join('\n')
  const run = buildRun(inputs, cfg.workspace)
  // docker reads --env KEY values from its own environment.
  return {command: 'docker', args: run.args, options: {env: {...childEnv(env), ...run.env}}}
}

const firstLine = (message = '') =>
  message
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .find((l) => l.trim())
    ?.trim() ?? ''

export class Outbox {
  constructor(cfg, upload, log = console.log) {
    this.cfg = cfg
    this.upload = upload
    this.log = log
    this.done = new Set()
    this.failures = new Map()
    this.uploaded = []
    this.skipped = 0
    rmSync(cfg.outbox, {recursive: true, force: true})
    mkdirSync(cfg.outbox, {recursive: true, mode: 0o777})
  }

  ready() {
    return readdirSync(this.cfg.outbox)
      .filter((f) => f.endsWith('.ready') && !f.startsWith('.'))
      .map((f) => f.slice(0, -'.ready'.length))
      .filter((name) => !this.done.has(name) && (this.failures.get(name) ?? 0) < 3)
      .sort()
  }

  async sweep() {
    for (const name of this.ready()) await this.send(name)
  }

  async send(name) {
    if (this.uploaded.length >= this.cfg.maxArtifacts) return this.skip(name)
    const dir = path.join(this.cfg.outbox, name)
    const zip = path.join(this.cfg.outbox, `${name}.zip`)
    let report = {}
    try {
      report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'))
    } catch {}
    try {
      await zipDirectory(dir, zip)
      const {id, size} = await this.upload({file: zip, name, retentionDays: this.cfg.retentionDays})
      this.done.add(name)
      const attempt = describe(report, name)
      const links = artifactLinks(this.cfg, id)
      const link = links.view || links.download
      this.uploaded.push({...attempt, name, id, size, ...links})
      this.answer(name, link)
      this.log(
        `\u001b[31m✘ ${attempt.label}\u001b[39m${attempt.error ? `\n  ${attempt.error}` : ''}\n  ${link}`
      )
    } catch (err) {
      if (err.conflict) {
        this.done.add(name)
        this.answer(name, '')
        this.log(
          `::warning::playwright: an artifact named ${name} already exists, the attempt was not uploaded`
        )
        return
      }
      const count = (this.failures.get(name) ?? 0) + 1
      this.failures.set(name, count)
      if (count >= 3) this.answer(name, '')
      this.log(
        `::warning::playwright: uploading ${name} failed${count >= 3 ? ', giving up' : ''}: ${err.message}`
      )
    } finally {
      rmSync(zip, {force: true})
    }
  }

  skip(name) {
    this.done.add(name)
    this.answer(name, '')
    if (!this.skipped++)
      this.log(
        `::warning::playwright: uploaded ${this.cfg.maxArtifacts} failed attempts, the limit of max-artifacts; further ones are not uploaded`
      )
  }

  // An empty answer means there is no link.
  answer(name, link) {
    const file = path.join(this.cfg.outbox, `${name}.link`)
    writeFileSync(`${file}.tmp`, link, {mode: 0o644})
    renameSync(`${file}.tmp`, file)
  }

  writeSummary() {
    if (!this.cfg.summary || !this.uploaded.length) return
    const skipped = this.skipped
      ? `\n${this.skipped} more failed attempts were not uploaded, see the log.\n`
      : ''
    appendFileSync(this.cfg.summary, summary(this.cfg.title, this.uploaded) + skipped)
  }
}

export function describe(report, name) {
  const test = report.test ?? {}
  const result = report.result ?? {}
  const title = (test.titlePath ?? []).join(' › ') || name
  const project = test.project ? `[${test.project}] ` : ''
  const retry = result.retry ? ` · retry ${result.retry}` : ''
  const location = test.location ? `${test.location.file}:${test.location.line}` : ''
  return {
    label: `${project}${title}${retry}`,
    title,
    project: test.project ?? '',
    retry: result.retry ?? 0,
    status: result.status ?? 'failed',
    error: firstLine(result.errors?.[0]?.message),
    location
  }
}

const cell = (value) => String(value).replace(/\|/g, '\\|').replace(/\n/g, ' ')

export function summary(title, uploaded) {
  const rows = [...uploaded]
    .sort(
      (a, b) =>
        a.title.localeCompare(b.title) || a.project.localeCompare(b.project) || a.retry - b.retry
    )
    .map(
      (u) =>
        `| ${cell(u.title)} | ${cell(u.project)} | ${u.retry} | ${u.status} | ${cell(u.error)} | ${[
          u.view && `[View Traces](${u.view})`,
          `[Download](${u.download})`
        ]
          .filter(Boolean)
          .join(' · ')} |`
    )
  return `### ${title}\n\n| Test | Project | Retry | Status | Error | Trace |\n| --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}\n`
}
