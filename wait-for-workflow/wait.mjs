export function input(name, env = process.env) {
  return (env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
}

// A run cancelled while pending in its concurrency group never creates its
// jobs, so a missing job only counts as pending while the run is.
export function outcome(run, jobs, jobName) {
  if (!run) return null
  const job = jobName ? jobs?.find((j) => j.name === jobName) : null
  const subject = job ?? (jobName && run.status !== 'completed' ? null : run)
  if (!subject) return null
  return {status: subject.status, conclusion: subject.conclusion, url: subject.html_url}
}

export function api({url, repository, token, sleep, fetch = globalThis.fetch, retries = 3}) {
  return async function get(path) {
    for (let attempt = 0; ; attempt++) {
      if (attempt) await sleep(2 ** attempt * 1000)
      let res
      try {
        res = await fetch(`${url}/repos/${repository}/${path}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28'
          }
        })
      } catch (err) {
        if (attempt < retries) continue
        throw err
      }
      if (res.ok) return res.json()
      const body = await res.text()
      if (res.status >= 500 && attempt < retries) continue
      throw new Error(`GET ${path}: ${res.status} ${body}`)
    }
  }
}

export async function wait({get, workflow, job, sha, event, interval, log, sleep}) {
  const label = job ? `${workflow} / ${job}` : workflow
  log(`wait-for-workflow: waiting for ${label} on ${sha}`)

  let seen = ''
  for (;;) {
    const runs = await get(
      `actions/workflows/${workflow}/runs?head_sha=${sha}&event=${event}&per_page=1`
    )
    const run = runs.workflow_runs?.[0]
    const jobs =
      run && job ? (await get(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`)).jobs : null
    const result = outcome(run, jobs, job)

    if (result?.url && result.url !== seen) {
      log(`wait-for-workflow: ${label} is ${result.url}`)
      seen = result.url
    }
    if (result?.status === 'completed') {
      if (result.conclusion === 'success') {
        log(`wait-for-workflow: ${label} succeeded: ${result.url}`)
        return true
      }
      log(`::error::wait-for-workflow: ${label} concluded ${result.conclusion}: ${result.url}`)
      return false
    }
    await sleep(interval * 1000)
  }
}
