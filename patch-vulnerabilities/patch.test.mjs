import assert from 'node:assert/strict'
import {test} from 'node:test'
import {
  autoMerge,
  bumps,
  commit,
  counts,
  directories,
  github,
  pullRequest,
  report,
  requestReview,
  reviewers
} from './patch.mjs'

test('directories lists where a tracked package-lock.json lives, root first', () => {
  const files = [
    'server/package-lock.json',
    'package.json',
    'package-lock.json',
    'bin/translate/package-lock.json',
    'node_modules/foo/package-lock.json',
    'test/fixtures/node_modules/bar/package-lock.json',
    'playwright/package-lock.json'
  ]
  assert.deepEqual(directories(files), ['.', 'bin/translate', 'playwright', 'server'])
})

test('directories takes an explicit list as it is', () => {
  assert.deepEqual(directories([], 'server\n\n./playwright\n'), ['server', 'playwright'])
})

const audit = (vulnerabilities) => ({
  auditReportVersion: 2,
  metadata: {vulnerabilities: {info: 0, low: 0, critical: 0, ...vulnerabilities}}
})

test('counts reads the vulnerable packages per severity from the audit', () => {
  assert.deepEqual(counts(audit({moderate: 2, high: 10})), {
    info: 0,
    low: 0,
    moderate: 2,
    high: 10,
    critical: 0
  })
  assert.deepEqual(counts({}), {info: 0, low: 0, moderate: 0, high: 0, critical: 0})
})

test('report gives the fixed and the remaining vulnerabilities of a lockfile', () => {
  const audits = {
    directory: 'container',
    before: audit({moderate: 3, high: 13}),
    after: audit({moderate: 2, high: 10})
  }
  const expected =
    '### ./container/package-lock.json\n\n' +
    'fixed 4 vulnerabilities (1 moderate, 3 high)  \n' +
    '12 vulnerabilities remain (2 moderate, 10 high)\n'
  assert.equal(report(audits), expected)
  assert.equal(report({...audits, inPullRequest: true}), expected)
})

test('report counts nothing as fixed for a severity that grew', () => {
  assert.equal(
    report({directory: '.', before: audit({high: 2}), after: audit({moderate: 1, high: 1})}),
    '### ./package-lock.json\n\n' +
      'fixed 1 vulnerability (1 high)  \n' +
      '2 vulnerabilities remain (1 moderate, 1 high)\n'
  )
})

test('report leaves out the severities when nothing got fixed', () => {
  assert.equal(
    report({directory: '.', before: audit({critical: 1}), after: audit({critical: 1})}),
    '### ./package-lock.json\n\nfixed 0 vulnerabilities  \n1 vulnerability remains (1 critical)\n'
  )
})

test('report says nothing is left in the summary, not in the pull request', () => {
  const audits = {directory: '.', before: audit({moderate: 1, high: 1}), after: audit({})}
  assert.equal(
    report(audits),
    '### ./package-lock.json\n\nfixed 2 vulnerabilities (1 moderate, 1 high)  \nno known vulnerabilities\n'
  )
  assert.equal(
    report({...audits, inPullRequest: true}),
    '### ./package-lock.json\n\nfixed 2 vulnerabilities (1 moderate, 1 high)\n'
  )
})

test('report says when a lockfile has no known vulnerabilities', () => {
  const audits = {directory: 'server', before: audit({}), after: audit({})}
  const expected = '### ./server/package-lock.json\n\nno known vulnerabilities\n'
  assert.equal(report(audits), expected)
  assert.equal(report({...audits, inPullRequest: true}), expected)
})

test('bumps lists every version of a package whose versions changed', () => {
  const lock = (packages) => ({
    packages: Object.fromEntries(
      Object.entries(packages).map(([path, version]) => [path, {version}])
    )
  })
  const before = lock({
    '': '1.0.0',
    'packages/own': '1.0.0',
    'node_modules/@scope/a': '1.9.0',
    'node_modules/b': '2.0.0',
    'node_modules/c/node_modules/b': '1.10.0',
    'node_modules/d/node_modules/b': '1.9.0',
    'node_modules/gone': '1.0.0',
    'node_modules/same': '1.0.0'
  })
  const after = lock({
    '': '1.0.1',
    'packages/own': '1.0.1',
    'node_modules/@scope/a': '1.10.0',
    'node_modules/b': '2.0.0',
    'node_modules/new': '3.0.0',
    'node_modules/x/node_modules/same': '1.0.0'
  })
  assert.deepEqual(bumps(before, after), [
    {name: '@scope/a', from: ['1.9.0'], to: ['1.10.0']},
    {name: 'b', from: ['1.9.0', '1.10.0', '2.0.0'], to: ['2.0.0']},
    {name: 'gone', from: ['1.0.0'], to: []},
    {name: 'new', from: [], to: ['3.0.0']}
  ])
})

test('report lists the changed packages, without mentioning a scope', () => {
  assert.equal(
    report({
      directory: '.',
      before: audit({high: 1}),
      after: audit({}),
      packages: [
        {name: '@scope/a', from: ['1.0.0', '2.0.0'], to: ['2.0.0']},
        {name: 'new', from: [], to: ['3.0.0']}
      ],
      inPullRequest: true
    }),
    '### ./package-lock.json\n\nfixed 1 vulnerability (1 high)\n\n' +
      '| Package | From | To |\n| --- | --- | --- |\n' +
      '| `@scope/a` | 1.0.0, 2.0.0 | 2.0.0 |\n| `new` | – | 3.0.0 |\n'
  )
})

function fakeGithub(answers) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({method: init.method ?? 'GET', url, body})
    const answer = answers.shift()
    if (!answer) throw new Error(`unexpected ${init.method ?? 'GET'} ${url}`)
    const [status, json] =
      Array.isArray(answer) && typeof answer[0] === 'number' ? answer : [200, answer]
    return {
      ok: status < 400,
      status,
      json: async () => json,
      text: async () => JSON.stringify(json)
    }
  }
  return {
    calls,
    gh: github({url: 'https://api.gh', repository: 'livingdocsIO/editor', token: 't', fetch})
  }
}

test('commit points the branch at the checked out commit and commits the files through GraphQL', async () => {
  const {calls, gh} = fakeGithub([
    [404, {message: 'Not Found'}],
    {ref: 'refs/heads/security/main', object: {sha: 'abc'}},
    {data: {createCommitOnBranch: {commit: {oid: 'def', url: 'https://gh/commit/def'}}}}
  ])
  const result = await commit({
    gh,
    branch: 'security/main',
    parent: 'abc',
    message: 'fix(deps): patch vulnerabilities',
    files: [{path: 'package-lock.json', contents: Buffer.from('{}\n')}]
  })
  assert.deepEqual(result, {oid: 'def', url: 'https://gh/commit/def'})
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    [
      'GET https://api.gh/repos/livingdocsIO/editor/git/ref/heads%2Fsecurity%2Fmain',
      'POST https://api.gh/repos/livingdocsIO/editor/git/refs',
      'POST https://api.gh/graphql'
    ]
  )
  assert.deepEqual(calls[1].body, {ref: 'refs/heads/security/main', sha: 'abc'})
  assert.deepEqual(calls[2].body.variables, {
    input: {
      branch: {repositoryNameWithOwner: 'livingdocsIO/editor', branchName: 'security/main'},
      expectedHeadOid: 'abc',
      message: {headline: 'fix(deps): patch vulnerabilities'},
      fileChanges: {additions: [{path: 'package-lock.json', contents: 'e30K'}]}
    }
  })
})

test('commit force-moves an existing branch and reports GraphQL errors', async () => {
  const {calls, gh} = fakeGithub([
    {ref: 'refs/heads/security/main', object: {sha: 'old'}},
    {ref: 'refs/heads/security/main', object: {sha: 'abc'}},
    {errors: [{message: 'Expected branch to point to "abc" but it did not'}]}
  ])
  await assert.rejects(
    commit({gh, branch: 'security/main', parent: 'abc', message: 'm', files: []}),
    /Expected branch to point to "abc"/
  )
  assert.equal(calls[1].method, 'PATCH')
  assert.equal(
    calls[1].url,
    'https://api.gh/repos/livingdocsIO/editor/git/refs/heads%2Fsecurity%2Fmain'
  )
  assert.deepEqual(calls[1].body, {sha: 'abc', force: true})
})

test('pullRequest reuses the open pull request of the branch, or opens one', async () => {
  const existing = fakeGithub([
    [{number: 7}],
    {node_id: 'PR_7', number: 7, html_url: 'https://gh/pull/7'}
  ])
  assert.deepEqual(
    await pullRequest({
      gh: existing.gh,
      base: 'main',
      branch: 'security/main',
      title: 'T',
      body: 'B'
    }),
    {id: 'PR_7', number: 7, url: 'https://gh/pull/7', created: false, reviewRequested: false}
  )
  assert.equal(
    existing.calls[0].url,
    'https://api.gh/repos/livingdocsIO/editor/pulls?state=open&head=livingdocsIO%3Asecurity%2Fmain&base=main'
  )
  assert.deepEqual(existing.calls[1], {
    method: 'PATCH',
    url: 'https://api.gh/repos/livingdocsIO/editor/pulls/7',
    body: {title: 'T', body: 'B'}
  })

  const fresh = fakeGithub([[], {node_id: 'PR_8', number: 8, html_url: 'https://gh/pull/8'}])
  assert.deepEqual(
    await pullRequest({gh: fresh.gh, base: 'main', branch: 'security/main', title: 'T', body: 'B'}),
    {id: 'PR_8', number: 8, url: 'https://gh/pull/8', created: true, reviewRequested: false}
  )
  assert.deepEqual(fresh.calls[1].body, {
    title: 'T',
    body: 'B',
    head: 'security/main',
    base: 'main'
  })
})

const requiredChecks = {
  type: 'required_status_checks',
  parameters: {required_status_checks: [{context: 'Unit'}]}
}
const pr = {id: 'PR_7', number: 7}

test('autoMerge enables auto-merge with the one token and approves with the other', async () => {
  const author = fakeGithub([
    [200, [{type: 'deletion'}, requiredChecks]],
    {data: {enablePullRequestAutoMerge: {clientMutationId: null}}}
  ])
  const approver = fakeGithub([{state: 'APPROVED'}])
  await autoMerge({gh: author.gh, approver: approver.gh, base: 'main', pr, oid: 'def'})
  assert.equal(
    author.calls[0].url,
    'https://api.gh/repos/livingdocsIO/editor/rules/branches/main?per_page=100'
  )
  assert.deepEqual(author.calls[1].body.variables, {
    input: {pullRequestId: 'PR_7', mergeMethod: 'REBASE', expectedHeadOid: 'def'}
  })
  assert.deepEqual(approver.calls, [
    {
      method: 'POST',
      url: 'https://api.gh/repos/livingdocsIO/editor/pulls/7/reviews',
      body: {event: 'APPROVE', commit_id: 'def'}
    }
  ])
})

test('autoMerge neither enables nor approves where no status check is required', async () => {
  const author = fakeGithub([[200, [{type: 'pull_request', parameters: {}}]]])
  const approver = fakeGithub([])
  await assert.rejects(
    autoMerge({gh: author.gh, approver: approver.gh, base: 'main', pr, oid: 'def'}),
    /no ruleset requires a status check on main/
  )
  assert.equal(author.calls.length, 1)
  assert.equal(approver.calls.length, 0)
})

test('autoMerge does not approve when auto-merge cannot be enabled', async () => {
  const author = fakeGithub([
    [200, [requiredChecks]],
    {errors: [{message: 'Auto merge is not allowed for this repository'}]}
  ])
  const approver = fakeGithub([])
  await assert.rejects(
    autoMerge({gh: author.gh, approver: approver.gh, base: 'main', pr, oid: 'def'}),
    /Auto merge is not allowed/
  )
  assert.equal(approver.calls.length, 0)
})

test('pullRequest says when a review is already requested', async () => {
  const open = {node_id: 'PR_7', number: 7, html_url: 'https://gh/pull/7'}
  const {gh} = fakeGithub([[200, [open]], {...open, requested_reviewers: [{login: 'ann'}]}])
  const made = await pullRequest({gh, base: 'main', branch: 'security/main', title: 't', body: 'b'})
  assert.equal(made.reviewRequested, true)
})

const owners = `# main reviewers
*  @ann @acme/web ben@example.com # everyone
/package.json
/package-lock.json
/tools/package.json
`

test('reviewers names every owner when the changed files have none', () => {
  assert.deepEqual(reviewers(owners, ['package.json', 'package-lock.json']), ['ann', 'acme/web'])
  assert.deepEqual(reviewers('.github/ @ann @ben\n', ['package-lock.json']), ['ann', 'ben'])
})

test('reviewers names nobody when GitHub asks the owner of a changed file', () => {
  assert.deepEqual(reviewers(owners, ['package.json', 'tools/package-lock.json']), [])
  assert.deepEqual(reviewers('', ['package.json']), [])
})

test('reviewers matches the patterns of CODEOWNERS', () => {
  const owned = (pattern, path) => !reviewers(`${pattern} @ann`, [path]).length
  for (const [pattern, path, expected] of [
    ['package.json', 'server/package.json', true],
    ['/package.json', 'server/package.json', false],
    ['package.json', 'packageXjson', false],
    ['server/', 'app/server/package.json', true],
    ['/server/', 'app/server/package.json', false],
    ['/server', 'server/package.json', true],
    ['server/*', 'server/package.json', true],
    ['server/*', 'server/app/package.json', false],
    ['server/**', 'server/app/package.json', true],
    ['**/app/package.json', 'server/app/package.json', true],
    ['*.json', 'server/package.json', true],
    ['*.js', 'package.json', false]
  ])
    assert.equal(owned(pattern, path), expected, `${pattern} on ${path}`)
})

test('requestReview asks one person, by the number of the pull request', async () => {
  const {gh, calls} = fakeGithub([[201, {}]])
  const candidates = ['acme/web', 'ann', 'ben']
  assert.equal(await requestReview({gh, pr: {number: 7}, candidates}), 'ben')
  assert.deepEqual(calls, [
    {
      method: 'POST',
      url: 'https://api.gh/repos/livingdocsIO/editor/pulls/7/requested_reviewers',
      body: {reviewers: ['ben']}
    }
  ])
})

test('requestReview asks the next one when GitHub refuses', async () => {
  const {gh, calls} = fakeGithub([
    [422, {message: 'not a collaborator'}],
    [201, {}]
  ])
  assert.equal(await requestReview({gh, pr: {number: 7}, candidates: ['ann', 'ben']}), 'ann')
  assert.equal(calls.length, 2)
})

test('requestReview asks a team only when there is no person', async () => {
  const {gh, calls} = fakeGithub([[201, {}]])
  assert.equal(await requestReview({gh, pr: {number: 7}, candidates: ['acme/web']}), 'acme/web')
  assert.deepEqual(calls[0].body, {team_reviewers: ['web']})
})

test('github reports REST errors with the status and body', async () => {
  const {gh} = fakeGithub([[403, {message: 'Resource not accessible by integration'}]])
  await assert.rejects(
    gh.rest('GET', 'git/ref/heads/main'),
    /GET git\/ref\/heads\/main: 403 .*not accessible/
  )
})
