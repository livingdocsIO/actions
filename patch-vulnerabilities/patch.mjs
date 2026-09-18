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

// The pull request leaves out that nothing is left once something got fixed,
// the run's summary says it.
export function report({directory, before, after, inPullRequest = false}) {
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
  return `### ${lockfile(directory)}\n\n${lines.join('  \n')}\n`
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
  return {number: pr.number, url: pr.html_url, created: !open}
}
