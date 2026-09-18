import assert from 'node:assert/strict'
import {test} from 'node:test'
import {commit, counts, directories, github, pullRequest, report} from './patch.mjs'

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
    [{number: 7, html_url: 'https://gh/pull/7'}],
    {number: 7, html_url: 'https://gh/pull/7'}
  ])
  assert.deepEqual(
    await pullRequest({
      gh: existing.gh,
      base: 'main',
      branch: 'security/main',
      title: 'T',
      body: 'B'
    }),
    {number: 7, url: 'https://gh/pull/7', created: false}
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

  const fresh = fakeGithub([[], {number: 8, html_url: 'https://gh/pull/8'}])
  assert.deepEqual(
    await pullRequest({gh: fresh.gh, base: 'main', branch: 'security/main', title: 'T', body: 'B'}),
    {number: 8, url: 'https://gh/pull/8', created: true}
  )
  assert.deepEqual(fresh.calls[1].body, {
    title: 'T',
    body: 'B',
    head: 'security/main',
    base: 'main'
  })
})

test('github reports REST errors with the status and body', async () => {
  const {gh} = fakeGithub([[403, {message: 'Resource not accessible by integration'}]])
  await assert.rejects(
    gh.rest('GET', 'git/ref/heads/main'),
    /GET git\/ref\/heads\/main: 403 .*not accessible/
  )
})
