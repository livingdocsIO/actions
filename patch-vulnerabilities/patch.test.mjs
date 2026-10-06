import assert from 'node:assert/strict'
import {test} from 'node:test'
import {
  advisories,
  commit,
  directories,
  diffLocks,
  fixedAdvisories,
  github,
  pullRequest,
  remaining,
  report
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

const lock = (packages) => ({
  packages: Object.fromEntries(Object.entries(packages).map(([path, version]) => [path, {version}]))
})

test('diffLocks names every package whose version changed, with nested copies', () => {
  const before = lock({
    '': '1.0.0',
    'node_modules/lodash': '4.17.20',
    'node_modules/express': '4.17.1',
    'node_modules/a/node_modules/minimist': '1.2.5',
    'node_modules/gone': '1.0.0'
  })
  const after = lock({
    '': '1.0.0',
    'node_modules/lodash': '4.17.21',
    'node_modules/express': '4.17.1',
    'node_modules/a/node_modules/minimist': '1.2.8',
    'node_modules/new': '2.0.0'
  })
  assert.deepEqual(diffLocks(before, after), [
    {name: 'minimist', path: 'node_modules/a/node_modules/minimist', from: '1.2.5', to: '1.2.8'},
    {name: 'gone', path: 'node_modules/gone', from: '1.0.0', to: null},
    {name: 'lodash', path: 'node_modules/lodash', from: '4.17.20', to: '4.17.21'},
    {name: 'new', path: 'node_modules/new', from: null, to: '2.0.0'}
  ])
})

const via = (source, name, severity, title) => ({
  source,
  name,
  dependency: name,
  title,
  url: `https://github.com/advisories/GHSA-${source}`,
  severity,
  range: '<1'
})

const audit = (vulnerabilities) => ({
  auditReportVersion: 2,
  vulnerabilities,
  metadata: {vulnerabilities: {total: Object.keys(vulnerabilities).length}}
})

const before = audit({
  lodash: {
    name: 'lodash',
    severity: 'high',
    isDirect: true,
    via: [via(1, 'lodash', 'high', 'Command Injection'), via(2, 'lodash', 'moderate', 'ReDoS')],
    fixAvailable: true
  },
  minimist: {
    name: 'minimist',
    severity: 'critical',
    isDirect: false,
    via: [via(3, 'minimist', 'critical', 'Prototype Pollution')],
    fixAvailable: {name: 'a', version: '2.0.0', isSemVerMajor: true}
  },
  // A package that is only vulnerable through another one.
  a: {name: 'a', severity: 'critical', isDirect: true, via: ['minimist'], fixAvailable: false}
})

const after = audit({
  minimist: before.vulnerabilities.minimist,
  a: before.vulnerabilities.a
})

test('advisories flattens the advisories of an audit, once each', () => {
  assert.deepEqual(
    [...advisories(before).values()].map((a) => `${a.id} ${a.name} ${a.severity} ${a.title}`),
    [
      '1 lodash high Command Injection',
      '2 lodash moderate ReDoS',
      '3 minimist critical Prototype Pollution'
    ]
  )
})

test('fixedAdvisories are the ones the fix made disappear', () => {
  assert.deepEqual(
    fixedAdvisories(before, after).map((a) => a.id),
    [1, 2]
  )
  assert.deepEqual(fixedAdvisories(before, before), [])
})

test('remaining lists the still vulnerable packages with how they could be fixed', () => {
  assert.deepEqual(remaining(after), [
    {name: 'a', severity: 'critical', advisories: [], fix: 'none'},
    {
      name: 'minimist',
      severity: 'critical',
      advisories: [advisories(after).get(3)],
      fix: 'a@2.0.0 (major)'
    }
  ])
})

test('report renders the changes of a directory as a markdown card', () => {
  const md = report({
    directory: 'server',
    changes: [
      {name: 'lodash', path: 'node_modules/lodash', from: '4.17.20', to: '4.17.21'},
      {name: 'lodash', path: 'node_modules/b/node_modules/lodash', from: '4.17.19', to: '4.17.21'},
      {name: 'tslib', path: 'node_modules/tslib', from: '2.0.0', to: '2.0.1'}
    ],
    fixed: fixedAdvisories(before, after),
    remaining: remaining(after)
  })
  assert.match(md, /^### server$/m)
  assert.match(md, /\| Package \| From \| To \| Advisories \|/)
  assert.match(
    md,
    /\| lodash \| 4\.17\.20 \| 4\.17\.21 \| high \[Command Injection\]\(https:\/\/github\.com\/advisories\/GHSA-1\)<br>moderate \[ReDoS\]\(https:\/\/github\.com\/advisories\/GHSA-2\) \|/
  )
  assert.match(md, /\| lodash \| 4\.17\.19 \| 4\.17\.21 \| ↑ \|/)
  assert.match(md, /\| tslib \| 2\.0\.0 \| 2\.0\.1 \| {2}\|/)
  assert.match(md, /Still vulnerable/)
  assert.match(
    md,
    /\| minimist \| critical \| critical \[Prototype Pollution\]\(https:\/\/github\.com\/advisories\/GHSA-3\) \| a@2\.0\.0 \(major\) \|/
  )
  assert.match(md, /\| a \| critical \| {2}\| none \|/)
})

test('report says when a directory is clean', () => {
  assert.equal(
    report({directory: '.', changes: [], fixed: [], remaining: []}),
    '### .\n\nNo known vulnerabilities.\n'
  )
})

test('report says when nothing could be fixed', () => {
  const md = report({directory: '.', changes: [], fixed: [], remaining: remaining(after)})
  assert.match(md, /^### \.\n\nNothing to fix automatically\.\n\n#### Still vulnerable/m)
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
