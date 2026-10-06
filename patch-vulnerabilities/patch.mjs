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

const packageName = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)

export function diffLocks(before, after) {
  const paths = new Set([
    ...Object.keys(before.packages ?? {}),
    ...Object.keys(after.packages ?? {})
  ])
  const changes = []
  for (const path of [...paths].sort()) {
    if (!path.includes('node_modules/')) continue
    const from = before.packages?.[path]?.version ?? null
    const to = after.packages?.[path]?.version ?? null
    if (from !== to) changes.push({name: packageName(path), path, from, to})
  }
  return changes
}

export function advisories(audit) {
  const found = new Map()
  for (const vulnerability of Object.values(audit.vulnerabilities ?? {})) {
    for (const via of vulnerability.via ?? []) {
      if (typeof via !== 'object' || found.has(via.source)) continue
      found.set(via.source, {
        id: via.source,
        name: via.name,
        severity: via.severity,
        title: via.title,
        url: via.url,
        range: via.range
      })
    }
  }
  return found
}

export function fixedAdvisories(before, after) {
  const left = advisories(after)
  return [...advisories(before).values()].filter((advisory) => !left.has(advisory.id))
}

function fixDescription(fixAvailable) {
  if (!fixAvailable) return 'none'
  if (fixAvailable === true) return 'npm audit fix'
  return `${fixAvailable.name}@${fixAvailable.version}${fixAvailable.isSemVerMajor ? ' (major)' : ''}`
}

export function remaining(audit) {
  const all = advisories(audit)
  return Object.values(audit.vulnerabilities ?? {})
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((vulnerability) => ({
      name: vulnerability.name,
      severity: vulnerability.severity,
      advisories: (vulnerability.via ?? [])
        .filter((via) => typeof via === 'object')
        .map((via) => all.get(via.source)),
      fix: fixDescription(vulnerability.fixAvailable)
    }))
}

const cell = (text) => String(text ?? '').replaceAll('|', '\\|')
const row = (...cells) => `| ${cells.map(cell).join(' | ')} |\n`
const links = (list) => list.map((a) => `${a.severity} [${cell(a.title)}](${a.url})`).join('<br>')

export function report({directory, changes, fixed, remaining}) {
  let md = `### ${directory}\n\n`
  if (!changes.length && !remaining.length) return `${md}No known vulnerabilities.\n`

  if (changes.length) {
    const byName = new Map()
    for (const advisory of fixed)
      byName.set(advisory.name, [...(byName.get(advisory.name) ?? []), advisory])
    const shown = new Set()
    md += row('Package', 'From', 'To', 'Advisories') + row('---', '---', '---', '---')
    for (const change of changes) {
      let about = ''
      if (byName.has(change.name)) {
        about = shown.has(change.name) ? '↑' : links(byName.get(change.name))
        shown.add(change.name)
      }
      md += row(change.name, change.from ?? '', change.to ?? 'removed', about)
    }
    for (const [name, list] of byName) {
      if (!shown.has(name)) md += row(name, '', '', links(list))
    }
  } else {
    md += 'Nothing to fix automatically.\n'
  }

  if (remaining.length) {
    md += '\n#### Still vulnerable\n\n'
    md += row('Package', 'Severity', 'Advisories', 'Fix') + row('---', '---', '---', '---')
    for (const left of remaining)
      md += row(left.name, left.severity, links(left.advisories), left.fix)
  }
  return md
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
