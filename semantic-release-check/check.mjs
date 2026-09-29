import {execFileSync} from 'node:child_process'
import {appendFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

// Mirrors the plugin-whitelist of @livingdocs/semantic-release-presets:
// release branches only take an initial or a patch release.
const ALLOWED = [null, 'patch']

const RELEASE_BRANCH_PATTERNS = [
  /^release-[0-9]{4}-(0[1-9]|1[0-2])$/i, // release-2018-09
  /^release-[0-9]{4}-(0[1-9]|1[0-2])-([0-9]|xx){1,2}$/i, // release-2018-09-24 / -xx
  /^release-[0-9]{4}-[0-9a-z]{4}$/i, // release-2018-kw24
  /^release-v?[0-9]{1,3}\.[0-9]{1,3}\.x$/i // release-v45.2.x
]

// Wider than what releases: every type the angular preset knows, plus the
// `feature` alias our history still uses.
export const CONVENTIONAL_TYPES = [
  'feat',
  'feature',
  'fix',
  'perf',
  'docs',
  'refactor',
  'style',
  'test',
  'chore',
  'build',
  'ci',
  'revert'
]
export const CONVENTIONAL_MODES = ['enforce', 'warn']

export function isConventional(message) {
  const header = message.split('\n', 1)[0].trim()
  if (/^Revert ".+"$/.test(header)) return true
  const match = header.match(/^(\w+)(\([^)]*\))?!?: \S/)
  return Boolean(match) && CONVENTIONAL_TYPES.includes(match[1].toLowerCase())
}

export function isReleaseBranch(name) {
  if (!name) return false
  return RELEASE_BRANCH_PATTERNS.some((re) => re.test(name))
}

export async function loadAnalyzer(dir = fileURLToPath(new URL('.', import.meta.url))) {
  const entry = join(dir, 'node_modules/@semantic-release/commit-analyzer/index.js')
  const {analyzeCommits} = await import(pathToFileURL(entry).href)
  return (messages) =>
    analyzeCommits(
      {},
      {
        commits: messages.map((message, i) => ({message, hash: String(i)})),
        logger: {log() {}},
        cwd: process.cwd()
      }
    )
}

export function nextVersion(last, release) {
  if (!release) return null
  if (!last) return '1.0.0'
  const [major, minor, patch] = last.split('.').map(Number)
  if (release === 'major') return `${major + 1}.0.0`
  if (release === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

// Like semantic-release: the last release is the highest version tag merged
// into the base branch, and the next one is made of every commit since then
// that the pull request's merge commit would bring along.
export function readHistory({cwd, baseRef, tagPrefix}) {
  const git = (...args) => execFileSync('git', args, {cwd, encoding: 'utf8'})
  const version = new RegExp(
    `^${tagPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+\\.\\d+\\.\\d+)$`
  )
  const tag = git('tag', '--merged', `origin/${baseRef}`, '--sort=-v:refname')
    .split('\n')
    .find((t) => version.test(t))
  const log = (range) =>
    git('log', '--no-merges', '--format=%B%x00', range)
      .split('\0')
      .map((m) => m.trim())
      .filter(Boolean)
  return {
    lastVersion: tag ? tag.match(version)[1] : null,
    messages: log(tag ? `${tag}..HEAD` : 'HEAD'),
    pullRequestMessages: log(`origin/${baseRef}..HEAD`)
  }
}

// Only the pull request's own commits: what is already on the base branch is
// not the author's to fix.
export function checkConventional(result, {pullRequestMessages, mode = 'enforce'}) {
  const invalid = pullRequestMessages.filter((m) => !isConventional(m))
  if (!invalid.length) return {...result, invalid}

  const count = `${invalid.length} commit(s) without a conventional prefix`
  const summary = [
    result.summary,
    '',
    `${mode === 'enforce' ? '' : 'Warning: '}${count}. Use \`<type>(<scope>): <subject>\` with a type of ${CONVENTIONAL_TYPES.map((t) => `\`${t}\``).join(', ')}:`,
    '',
    ...invalid.map((m) => `- ${m.split('\n', 1)[0]}`)
  ].join('\n')

  if (mode !== 'enforce') return {...result, summary, invalid}
  return {
    ...result,
    conclusion: 'failure',
    title: result.conclusion === 'failure' ? result.title : `${count}, ${result.title}`,
    summary,
    invalid
  }
}

export async function verdict({analyze, baseRef, tagPrefix = 'v', lastVersion, messages}) {
  const release = await analyze(messages)
  const next = nextVersion(lastVersion, release)
  const since = lastVersion ? `since \`${tagPrefix}${lastVersion}\`` : 'without a previous release'
  const made = next
    ? `${messages.length} commit(s) ${since} make a \`${release}\` release: \`${tagPrefix}${next}\`.`
    : `${messages.length} commit(s) ${since} make no release.`
  const output = {release: release ?? '', version: next ? `${tagPrefix}${next}` : ''}

  if (!isReleaseBranch(baseRef) || ALLOWED.includes(release) || !lastVersion) {
    return {
      ...output,
      conclusion: 'success',
      title: next ? `${tagPrefix}${next} (${release} release)` : 'no release',
      summary: made
    }
  }

  const offending = []
  for (const message of messages) {
    const r = await analyze([message])
    if (!ALLOWED.includes(r)) offending.push(`- [${r}] ${message.split('\n', 1)[0]}`)
  }
  return {
    ...output,
    conclusion: 'failure',
    title: `${release} release ${tagPrefix}${next} not allowed on ${baseRef}`,
    summary: [
      made,
      '',
      `Release branch \`${baseRef}\` takes only a patch release, these commits make more:`,
      '',
      ...offending
    ].join('\n')
  }
}

async function patchCheckRun({token, checkRunId, output}) {
  const api = process.env.GITHUB_API_URL || 'https://api.github.com'
  const res = await fetch(
    `${api}/repos/${process.env.GITHUB_REPOSITORY}/check-runs/${checkRunId}`,
    {
      method: 'PATCH',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({output})
    }
  )
  if (!res.ok)
    throw new Error(`GitHub API ${res.status} updating the check run: ${await res.text()}`)
}

function setOutputs(outputs) {
  if (!process.env.GITHUB_OUTPUT) return
  for (const [key, value] of Object.entries(outputs)) {
    const delimiter = `EOF_${crypto.randomUUID()}`
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}<<${delimiter}\n${value}\n${delimiter}\n`)
  }
}

async function main() {
  const {BASE_REF, TOKEN, CHECK_RUN_ID, ANALYZER_DIR, REPO_PATH, TAG_PREFIX} = process.env
  const mode = process.env.CONVENTIONAL_COMMITS || 'enforce'
  if (!BASE_REF) throw new Error('runs on pull_request events only')
  if (!CONVENTIONAL_MODES.includes(mode)) {
    throw new Error(
      `conventional-commits must be one of ${CONVENTIONAL_MODES.join(', ')}, got '${mode}'`
    )
  }

  let history
  try {
    history = readHistory({cwd: REPO_PATH, baseRef: BASE_REF, tagPrefix: TAG_PREFIX})
  } catch (error) {
    throw new Error(
      `needs a checkout with full history and tags (fetch-depth: 0): ${error.message}`
    )
  }

  const analyze = await loadAnalyzer(ANALYZER_DIR)
  const {invalid, ...result} = checkConventional(
    await verdict({analyze, baseRef: BASE_REF, tagPrefix: TAG_PREFIX, ...history}),
    {pullRequestMessages: history.pullRequestMessages, mode}
  )
  const level = mode === 'enforce' ? 'error' : 'warning'
  for (const message of invalid) {
    // A workflow command ends at the first newline and treats % as an escape.
    const header = message.split('\n', 1)[0].replaceAll('%', '%25').replaceAll('\r', '%0D')
    console.log(`::${level}::Commit without a conventional prefix: ${header}`)
  }
  console.log(`${result.title}\n${result.summary}`)
  setOutputs(result)

  if (CHECK_RUN_ID) {
    await patchCheckRun({
      token: TOKEN,
      checkRunId: CHECK_RUN_ID,
      output: {title: result.title, summary: result.summary}
    })
  }
  return result.conclusion === 'success' ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.log(`::error::semantic-release-check: ${error.message}`)
      process.exitCode = 1
    })
}
