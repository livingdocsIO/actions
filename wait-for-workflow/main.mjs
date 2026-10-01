import {setTimeout as sleep} from 'node:timers/promises'
import {appendFileSync} from 'node:fs'
import {api, input, supersedable, wait} from './wait.mjs'

const get = api({
  url: process.env.GITHUB_API_URL,
  repository: process.env.GITHUB_REPOSITORY,
  token: input('token'),
  sleep
})

try {
  const result = await wait({
    get,
    workflow: input('workflow'),
    job: input('job'),
    sha: input('sha'),
    event: input('event'),
    branch: supersedable(process.env, input('sha')),
    interval: Number(input('interval')),
    log: console.log,
    sleep
  })
  appendFileSync(process.env.GITHUB_OUTPUT, `superseded=${result === 'superseded'}\n`)
  process.exitCode = result === 'failed' ? 1 : 0
} catch (err) {
  console.log(`::error::wait-for-workflow: ${err.message}`)
  process.exitCode = 1
}
