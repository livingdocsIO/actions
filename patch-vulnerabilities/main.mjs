import {execFile} from 'node:child_process'
import {appendFileSync, existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {
  autoMerge,
  bumps,
  commit,
  directories,
  github,
  input,
  lockfile,
  pullRequest,
  report,
  requestReview,
  reviewers
} from './patch.mjs'

const run = promisify(execFile)
const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd()
const log = (line) => console.log(line)
const output = (name, value) => appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)

async function git(...args) {
  const {stdout} = await run('git', args, {cwd: workspace})
  return stdout
}

// npm audit exits 1 while there are vulnerabilities, so the exit code says
// nothing; the JSON on stdout does.
async function npmJson(args, cwd, env) {
  let stdout, stderr
  try {
    ;({stdout, stderr} = await run('npm', [...args, '--json'], {
      cwd,
      env,
      maxBuffer: 64 * 1024 * 1024
    }))
  } catch (err) {
    if (err.stdout === undefined) throw err
    ;({stdout, stderr} = err)
  }
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(
      `npm ${args.join(' ')} printed no JSON: ${(stderr || stdout).trim().slice(-2000)}`
    )
  }
}

// GitHub reads the first of these that exists, on the base the checkout is on.
function codeowners() {
  const file = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']
    .map((path) => join(workspace, path))
    .find(existsSync)
  return file ? readFileSync(file, 'utf8') : ''
}

const manifests = ['package.json', 'package-lock.json']

async function patch(directory, {npmEnv, minReleaseAge}) {
  const cwd = join(workspace, directory)
  const read = () =>
    Object.fromEntries(manifests.map((name) => [name, readFileSync(join(cwd, name))]))
  const before = read()

  await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd,
    env: npmEnv,
    maxBuffer: 16 * 1024 * 1024
  })
  const audit = await npmJson(['audit'], cwd, npmEnv)
  const fix = await npmJson(
    ['audit', 'fix', '--ignore-scripts', '--no-fund', `--min-release-age=${minReleaseAge}`],
    cwd,
    npmEnv
  )
  const after = read()
  const auditAfter = fix.audit ?? (await npmJson(['audit'], cwd, npmEnv))

  const files = manifests
    .filter((name) => !before[name].equals(after[name]))
    .map((name) => ({
      path: directory === '.' ? name : `${directory}/${name}`,
      contents: after[name]
    }))
  const packages = bumps(
    JSON.parse(before['package-lock.json']),
    JSON.parse(after['package-lock.json'])
  )
  const audits = {directory, before: audit, after: auditAfter, packages}
  return {
    files,
    card: report(audits),
    pullRequestCard: report({...audits, inPullRequest: true}),
    left: auditAfter.metadata?.vulnerabilities?.total ?? 0
  }
}

try {
  const token = input('token')
  if (!token) throw new Error('the token input is required')
  const base = input('base') || process.env.GITHUB_REF_NAME
  const branch = input('branch') || `security/${base}`
  const title = input('title') || `Patch vulnerabilities [${base}]`
  const minReleaseAge = input('min-release-age') || '0'
  const npmEnv = {...process.env, ...(input('npm-token') ? {NPM_TOKEN: input('npm-token')} : {})}

  const parent = (await git('rev-parse', 'HEAD')).trim()
  const tracked = (await git('ls-files', '-z', '--', '*package-lock.json'))
    .split('\0')
    .filter(Boolean)
  const dirs = directories(tracked, input('directories'))
  if (!dirs.length) throw new Error('no package-lock.json in the repository')
  log(`patch-vulnerabilities: ${dirs.join(', ')} on ${base} at ${parent.slice(0, 7)}`)

  const files = []
  const cards = []
  const pullRequestCards = []
  let left = 0
  let failed = 0
  for (const directory of dirs) {
    log(`::group::${directory}`)
    try {
      const result = await patch(directory, {npmEnv, minReleaseAge})
      files.push(...result.files)
      cards.push(result.card)
      pullRequestCards.push(result.pullRequestCard)
      left += result.left
      log(result.card)
    } catch (err) {
      failed++
      log(`::error::patch-vulnerabilities: ${directory}: ${err.message}`)
      const card = `### ${lockfile(directory)}\n\n:warning: ${err.message.split('\n')[0]}\n`
      cards.push(card)
      pullRequestCards.push(card)
    }
    log('::endgroup::')
  }

  const client = (token) =>
    github({
      url: process.env.GITHUB_API_URL,
      graphqlUrl: process.env.GITHUB_GRAPHQL_URL,
      repository: process.env.GITHUB_REPOSITORY,
      token
    })
  const gh = client(token)
  const runUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
  let status = `Nothing to commit on \`${base}\`.`
  output('changed', String(files.length > 0))
  if (files.length) {
    const made = await commit({gh, branch, parent, message: input('commit-message'), files})
    const body = `${pullRequestCards.join('\n')}\n---\n\nOpened by [patch-vulnerabilities](${runUrl}) from \`${parent.slice(0, 7)}\` on \`${base}\`.\n`
    const pr = await pullRequest({gh, base, branch, title, body})
    status = `Pull request [#${pr.number}](${pr.url}) ${pr.created ? 'opened' : 'updated'} with commit [\`${made.oid.slice(0, 7)}\`](${made.url}) on \`${branch}\`.`
    let merges = false
    if (input('auto-merge') !== 'false') {
      try {
        await autoMerge({gh, approver: client(input('approve-token')), base, pr, oid: made.oid})
        merges = true
        status += ' It is approved and merges once the required checks pass.'
      } catch (err) {
        log(
          `::warning::patch-vulnerabilities: the pull request needs a person to approve or merge it: ${err.message}`
        )
        status += ' It needs a person to approve or merge it, see the warning of the run.'
      }
    }
    if (!merges && !pr.reviewRequested) {
      const candidates = reviewers(
        codeowners(),
        files.map((file) => file.path)
      )
      try {
        if (candidates.length)
          status += ` Review requested from ${await requestReview({gh, pr, candidates})}.`
      } catch (err) {
        log(`::warning::patch-vulnerabilities: no code owner could be asked: ${err.message}`)
      }
    }
    output('commit', made.oid)
    output('pull-request-number', String(pr.number))
    output('pull-request-url', pr.url)
  }
  if (left)
    status += ` ${left} ${left === 1 ? 'vulnerability stays' : 'vulnerabilities stay'} open.`
  log(`patch-vulnerabilities: ${status}`)

  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${title}\n\n${status}\n\n${cards.join('\n')}`)
  if (failed) throw new Error(`${failed} of ${dirs.length} directories failed`)
} catch (err) {
  log(`::error::patch-vulnerabilities: ${err.message}`)
  process.exitCode = 1
}
