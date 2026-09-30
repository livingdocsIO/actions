import assert from 'node:assert/strict'
import {test} from 'node:test'
import {api, outcome, wait} from './wait.mjs'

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
  const ok = await wait({
    get,
    workflow: 'test.yml',
    job: 'Unit',
    sha: 'abc',
    event: 'push',
    interval: 1,
    log: (l) => lines.push(l),
    sleep: async () => slept++
  })
  assert.equal(ok, true)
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
  const ok = await wait({
    get,
    workflow: 'test.yml',
    job: 'Unit',
    sha: 'abc',
    event: 'push',
    interval: 1,
    log: (l) => lines.push(l),
    sleep: async () => assert.fail('slept')
  })
  assert.equal(ok, false)
  assert.equal(
    lines.at(-1),
    '::error::wait-for-workflow: test.yml / Unit concluded cancelled: https://gh/runs/1'
  )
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
