import assert from 'node:assert/strict'
import {test} from 'node:test'
import {api, outcome, supersedable, wait} from './wait.mjs'

const run = (status, conclusion) => ({id: 1, status, conclusion, html_url: 'https://gh/runs/1'})
const job = (name, status, conclusion) => ({
  name,
  status,
  conclusion,
  html_url: `https://gh/runs/1/job/${name}`
})

test('outcome waits while there is no run', () => {
  assert.equal(outcome(undefined, null, ''), null)
  assert.equal(outcome(undefined, null, 'Unit'), null)
})

test('outcome reads the run without a job', () => {
  assert.deepEqual(outcome(run('completed', 'success'), null, ''), {
    status: 'completed',
    conclusion: 'success',
    url: 'https://gh/runs/1'
  })
})

test('outcome reads the named job, not the run', () => {
  const jobs = [job('Lint', 'completed', 'failure'), job('Unit', 'completed', 'success')]
  assert.deepEqual(outcome(run('in_progress', null), jobs, 'Unit'), {
    status: 'completed',
    conclusion: 'success',
    url: 'https://gh/runs/1/job/Unit'
  })
})

test('outcome waits for a job the running run has not created yet', () => {
  assert.equal(outcome(run('queued', null), [], 'Unit'), null)
})

test('outcome takes the run of a run superseded before it created its jobs', () => {
  assert.deepEqual(outcome(run('completed', 'cancelled'), [], 'Unit'), {
    status: 'completed',
    conclusion: 'cancelled',
    url: 'https://gh/runs/1'
  })
})

function fake(responses) {
  const calls = []
  return {
    calls,
    get: async (path) => {
      calls.push(path)
      const next = responses.shift()
      return typeof next === 'function' ? next(path) : next
    }
  }
}

test('wait polls until the job completes and links it once', async () => {
  const {get} = fake([
    {workflow_runs: []},
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'in_progress', null)]},
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'completed', 'success')]}
  ])
  const lines = []
  let slept = 0
  const result = await wait({
    get,
    workflow: 'test.yml',
    job: 'Unit',
    sha: 'abc',
    event: 'push',
    interval: 1,
    log: (l) => lines.push(l),
    sleep: async () => slept++
  })
  assert.equal(result, 'succeeded')
  assert.equal(slept, 2)
  assert.deepEqual(lines, [
    'wait-for-workflow: waiting for test.yml / Unit on abc',
    'wait-for-workflow: test.yml / Unit is https://gh/runs/1/job/Unit',
    'wait-for-workflow: test.yml / Unit succeeded: https://gh/runs/1/job/Unit'
  ])
})

test('wait fails on a run cancelled before it started', async () => {
  const {get} = fake([{workflow_runs: [run('completed', 'cancelled')]}, {jobs: []}])
  const lines = []
  const result = await wait({
    get,
    workflow: 'test.yml',
    job: 'Unit',
    sha: 'abc',
    event: 'push',
    interval: 1,
    log: (l) => lines.push(l),
    sleep: async () => assert.fail('slept')
  })
  assert.equal(result, 'failed')
  assert.equal(
    lines.at(-1),
    '::error::wait-for-workflow: test.yml / Unit concluded cancelled: https://gh/runs/1'
  )
})

const waitOn = (get, lines, slept) =>
  wait({
    get,
    workflow: 'test.yml',
    job: 'Unit',
    sha: 'abc1234',
    event: 'push',
    branch: 'release-2026-07',
    interval: 1,
    log: (l) => lines.push(l),
    sleep: async () => slept.push(1)
  })

test('wait takes the run of its own branch, not a newer one of the same commit', async () => {
  const runs = [
    {...run('completed', 'cancelled'), head_branch: 'bump/release-2026-07'},
    {...run('completed', 'success'), head_branch: 'feat/x'}
  ]
  const get = async (path) => {
    const query = new URL(path, 'https://gh').searchParams
    const branch = query.get('branch')
    return {
      workflow_runs: runs
        .filter((r) => !branch || r.head_branch === branch)
        .slice(0, Number(query.get('per_page')))
    }
  }
  const args = {
    get,
    workflow: 'test.yml',
    sha: 'abc1234',
    event: 'push',
    interval: 1,
    log: () => {},
    sleep: async () => assert.fail('slept')
  }
  assert.equal(await wait({...args, branch: 'feat/x'}), 'succeeded')
  assert.equal(await wait({...args, branch: ''}), 'failed')
})

test('wait stops once the branch moved past the commit', async () => {
  const {get, calls} = fake([
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'in_progress', null)]},
    {object: {sha: 'abc1234'}},
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'in_progress', null)]},
    {object: {sha: 'def5678'}},
    {status: 'ahead'}
  ])
  const lines = []
  const slept = []
  assert.equal(await waitOn(get, lines, slept), 'superseded')
  assert.equal(slept.length, 1)
  assert.equal(calls[2], 'git/ref/heads/release-2026-07')
  assert.equal(calls[6], 'compare/abc1234...def5678')
  assert.equal(
    lines.at(-1),
    '::notice::wait-for-workflow: release-2026-07 moved on to def5678, the newer run releases instead of abc1234'
  )
})

test('wait keeps waiting for a branch reset to an older commit', async () => {
  const {get} = fake([
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'in_progress', null)]},
    {object: {sha: 'fff0000'}},
    {status: 'behind'},
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'completed', 'success')]}
  ])
  const slept = []
  assert.equal(await waitOn(get, [], slept), 'succeeded')
  assert.equal(slept.length, 1)
})

test('wait reports a finished run even when the branch has moved', async () => {
  const {get, calls} = fake([
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'completed', 'success')]}
  ])
  assert.equal(await waitOn(get, [], []), 'succeeded')
  assert.equal(calls.length, 2)
})

test('wait keeps waiting when the branch head cannot be read', async () => {
  const {get} = fake([
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'in_progress', null)]},
    () => {
      throw new Error('GET git/ref/heads/release-2026-07: 404')
    },
    {workflow_runs: [run('in_progress', null)]},
    {jobs: [job('Unit', 'completed', 'success')]}
  ])
  const slept = []
  assert.equal(await waitOn(get, [], slept), 'succeeded')
  assert.equal(slept.length, 1)
})

test('only a push to a branch for its own commit can be superseded', () => {
  const env = {GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feat/x', GITHUB_SHA: 'abc'}
  assert.equal(supersedable(env, 'abc'), 'feat/x')
  assert.equal(supersedable(env, 'other'), '')
  assert.equal(supersedable({...env, GITHUB_EVENT_NAME: 'workflow_dispatch'}, 'abc'), '')
  assert.equal(supersedable({...env, GITHUB_REF: 'refs/tags/v1.0.0'}, 'abc'), '')
})

test('api retries server errors and sends the token as a header', async () => {
  const seen = []
  const slept = []
  const responses = [new Response('down', {status: 502}), Response.json({ok: 1})]
  const get = api({
    url: 'https://api',
    repository: 'o/r',
    token: 't',
    sleep: async (ms) => slept.push(ms),
    fetch: async (url, opts) => {
      seen.push([url, opts.headers.Authorization])
      return responses.shift()
    }
  })
  assert.deepEqual(await get('actions/runs/1'), {ok: 1})
  assert.deepEqual(seen, [
    ['https://api/repos/o/r/actions/runs/1', 'Bearer t'],
    ['https://api/repos/o/r/actions/runs/1', 'Bearer t']
  ])
  assert.deepEqual(slept, [2000])
})

test('api backs off between retries and gives up after the last', async () => {
  const slept = []
  const get = api({
    url: 'https://api',
    repository: 'o/r',
    token: 't',
    sleep: async (ms) => slept.push(ms),
    fetch: async () => {
      throw new TypeError('fetch failed')
    }
  })
  await assert.rejects(get('x'), /fetch failed/)
  assert.deepEqual(slept, [2000, 4000, 8000])
})

test('api does not retry client errors', async () => {
  let calls = 0
  const get = api({
    url: 'https://api',
    repository: 'o/r',
    token: 't',
    sleep: async () => assert.fail('slept'),
    fetch: async () => {
      calls++
      return new Response('nope', {status: 404})
    }
  })
  await assert.rejects(get('x'), /GET x: 404 nope/)
  assert.equal(calls, 1)
})
