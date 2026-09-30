import {setTimeout as sleep} from 'node:timers/promises'
import {api, input, wait} from './wait.mjs'

const get = api({
  url: process.env.GITHUB_API_URL,
  repository: process.env.GITHUB_REPOSITORY,
  token: input('token'),
  sleep
})

try {
  const ok = await wait({
    get,
    workflow: input('workflow'),
    job: input('job'),
    sha: input('sha'),
    event: input('event'),
    interval: Number(input('interval')),
    log: console.log,
    sleep
  })
  process.exitCode = ok ? 0 : 1
} catch (err) {
  console.log(`::error::wait-for-workflow: ${err.message}`)
  process.exitCode = 1
}
