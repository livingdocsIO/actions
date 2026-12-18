export function input(name, env = process.env) {
  return (env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
}

// Every tracked package-lock.json outside node_modules names a directory to
// audit. The root comes first, so its card is on top.
export function directories(trackedFiles, explicit = '') {
  if (explicit.trim()) {
    return explicit
      .split('\n')
      .map((line) => line.trim().replace(/^\.\//, ''))
      .filter(Boolean)
  }
  return trackedFiles
    .filter((file) => /(^|\/)package-lock\.json$/.test(file) && !/(^|\/)node_modules\//.test(file))
    .map((file) => file.replace(/\/?package-lock\.json$/, '') || '.')
    .sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)))
}

export const lockfile = (directory) =>
  directory === '.' ? './package-lock.json' : `./${directory}/package-lock.json`

const severities = ['info', 'low', 'moderate', 'high', 'critical']

export function counts(audit) {
  const found = audit.metadata?.vulnerabilities ?? {}
  return Object.fromEntries(severities.map((severity) => [severity, found[severity] ?? 0]))
}

const sum = (counts) => severities.reduce((total, severity) => total + counts[severity], 0)

const vulnerabilities = (total) => `${total} ${total === 1 ? 'vulnerability' : 'vulnerabilities'}`

function bySeverity(counts) {
  const parts = severities
    .filter((severity) => counts[severity])
    .map((severity) => `${counts[severity]} ${severity}`)
  return parts.length ? ` (${parts.join(', ')})` : ''
}

function versions(lock) {
  const found = new Map()
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path.includes('node_modules/') || !entry.version) continue
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    if (!found.has(name)) found.set(name, new Set())
    found.get(name).add(entry.version)
  }
  return found
}

// A package can be installed in several versions, so a change lists all of them.
export function bumps(before, after) {
  const from = versions(before)
  const to = versions(after)
  const list = (found, name) =>
    [...(found.get(name) ?? [])].sort((a, b) => a.localeCompare(b, 'en', {numeric: true}))
  return [...new Set([...from.keys(), ...to.keys()])]
    .sort()
    .map((name) => ({name, from: list(from, name), to: list(to, name)}))
    .filter((bump) => bump.from.join() !== bump.to.join())
}

// Backticks keep a scope like @fastify from mentioning the GitHub user.
function bumpTable(packages) {
  if (!packages.length) return ''
  const rows = packages.map(
    ({name, from, to}) => `| \`${name}\` | ${from.join(', ') || '–'} | ${to.join(', ') || '–'} |`
  )
  return `\n| Package | From | To |\n| --- | --- | --- |\n${rows.join('\n')}\n`
}

// The pull request leaves out that nothing is left once something got fixed,
// the run's summary says it.
export function report({directory, before, after, packages = [], inPullRequest = false}) {
  const left = counts(after)
  const was = counts(before)
  const fixed = Object.fromEntries(
    severities.map((severity) => [severity, Math.max(0, was[severity] - left[severity])])
  )
  const lines = []
  if (sum(fixed) || sum(left))
    lines.push(`fixed ${vulnerabilities(sum(fixed))}${bySeverity(fixed)}`)
  if (sum(left))
    lines.push(
      `${vulnerabilities(sum(left))} ${sum(left) === 1 ? 'remains' : 'remain'}${bySeverity(left)}`
    )
  else if (!inPullRequest || !sum(fixed)) lines.push('no known vulnerabilities')
  return `### ${lockfile(directory)}\n\n${lines.join('  \n')}\n${bumpTable(packages)}`
}

export function github({
  url,
  graphqlUrl = `${url}/graphql`,
  repository,
  token,
  fetch = globalThis.fetch
}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  }

  async function rest(method, path, body, missing = []) {
    const res = await fetch(`${url}/repos/${repository}/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    if (res.ok) return res.json()
    if (missing.includes(res.status)) return null
    throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  }

  async function graphql(query, variables) {
    const res = await fetch(graphqlUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({query, variables})
    })
    if (!res.ok) throw new Error(`graphql: ${res.status} ${await res.text()}`)
    const json = await res.json()
    if (json.errors?.length)
      throw new Error(`graphql: ${json.errors.map((e) => e.message).join('; ')}`)
    return json.data
  }

  return {repository, rest, graphql}
}

// The branch is pointed at the commit the files were computed from, then the
// commit is made through GraphQL: GitHub signs commits it creates for an App,
// which a commit pushed with git never is.
export async function commit({gh, branch, parent, message, files}) {
  const ref = encodeURIComponent(`heads/${branch}`)
  const existing = await gh.rest('GET', `git/ref/${ref}`, undefined, [404])
  if (existing) await gh.rest('PATCH', `git/refs/${ref}`, {sha: parent, force: true})
  else await gh.rest('POST', 'git/refs', {ref: `refs/heads/${branch}`, sha: parent})

  const data = await gh.graphql(
    `mutation ($input: CreateCommitOnBranchInput!) {
      createCommitOnBranch(input: $input) { commit { oid url } }
    }`,
    {
      input: {
        branch: {repositoryNameWithOwner: gh.repository, branchName: branch},
        expectedHeadOid: parent,
        message: {headline: message},
        fileChanges: {
          additions: files.map((file) => ({
            path: file.path,
            contents: file.contents.toString('base64')
          }))
        }
      }
    }
  )
  return data.createCommitOnBranch.commit
}

export async function pullRequest({gh, base, branch, title, body}) {
  const owner = gh.repository.split('/')[0]
  const head = encodeURIComponent(`${owner}:${branch}`)
  const [open] = await gh.rest(
    'GET',
    `pulls?state=open&head=${head}&base=${encodeURIComponent(base)}`
  )
  const pr = open
    ? await gh.rest('PATCH', `pulls/${open.number}`, {title, body})
    : await gh.rest('POST', 'pulls', {title, body, head: branch, base})
  return {
    id: pr.node_id,
    number: pr.number,
    url: pr.html_url,
    created: !open,
    reviewRequested: Boolean(pr.requested_reviewers?.length || pr.requested_teams?.length)
  }
}

function ownerPattern(pattern) {
  const anchored = pattern.slice(0, -1).includes('/')
  const glob = pattern.replace(/^\//, '').replace(/\/$/, '')
  const source = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
    if (token === '**/') return '(?:.*/)?'
    if (token === '**') return '.*'
    if (token === '*') return '[^/]*'
    if (token === '?') return '[^/]'
    return `\\${token}`
  })
  let below = '(?:/.*)?'
  if (pattern.endsWith('/')) below = '/.*'
  else if (pattern.endsWith('/*')) below = ''
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${source}${below}$`)
}

// Nobody when a changed file has an owner, because GitHub asks that one itself.
// Otherwise every owner the file names.
export function reviewers(codeowners, paths) {
  const rules = codeowners
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*/, '').trim())
    .filter(Boolean)
    .map((line) => {
      const [pattern, ...owners] = line.split(/\s+/)
      return {pattern: ownerPattern(pattern), owners}
    })
  const owned = paths.some(
    (path) => rules.findLast((rule) => rule.pattern.test(path))?.owners.length
  )
  if (owned) return []
  const names = rules
    .flatMap((rule) => rule.owners)
    .filter((owner) => owner.startsWith('@'))
    .map((owner) => owner.slice(1))
  return [...new Set(names)]
}

// One of the candidates, a team only without people, picked by the pull request's number so that it is not
// always the first. GitHub refuses someone without access, then the next is asked.
export async function requestReview({gh, pr, candidates}) {
  const people = candidates.filter((name) => !name.includes('/'))
  const pool = people.length ? people : candidates
  const start = pr.number % pool.length
  let refused
  for (const name of [...pool.slice(start), ...pool.slice(0, start)]) {
    const body = name.includes('/') ? {team_reviewers: [name.split('/')[1]]} : {reviewers: [name]}
    try {
      await gh.rest('POST', `pulls/${pr.number}/requested_reviewers`, body)
      return name
    } catch (err) {
      refused = err
    }
  }
  throw refused
}

// The token that opened the pull request enables auto-merge, because a merge by
// GITHUB_TOKEN starts no workflows on the base. It cannot approve its own pull
// request, so the approver is another identity. Without a required check the
// approval alone would merge, so such a base is refused.
export async function autoMerge({gh, approver, base, pr, oid}) {
  const rules = await gh.rest('GET', `rules/branches/${encodeURIComponent(base)}?per_page=100`)
  const checked = rules.some(
    (rule) =>
      rule.type === 'required_status_checks' && rule.parameters.required_status_checks.length
  )
  if (!checked) throw new Error(`no ruleset requires a status check on ${base}`)

  await gh.graphql(
    `mutation ($input: EnablePullRequestAutoMergeInput!) {
      enablePullRequestAutoMerge(input: $input) { clientMutationId }
    }`,
    {input: {pullRequestId: pr.id, mergeMethod: 'REBASE', expectedHeadOid: oid}}
  )
  await approver.rest('POST', `pulls/${pr.number}/reviews`, {event: 'APPROVE', commit_id: oid})
}
