import {spawnSync} from 'node:child_process'
import {imageName, input} from './args.mjs'

const id = process.env.STATE_id
if (!id) process.exit(0)

const label = input('name') || imageName(input('image'))

// A container that died mid-job drops its network alias, which the job only sees as DNS errors.
// With --restart the status reads running again, so the restart count has to be checked too.
const inspect = spawnSync(
  'docker',
  [
    'inspect',
    '-f',
    '{{.State.Status}} restarts={{.RestartCount}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} finished={{.State.FinishedAt}}',
    id
  ],
  {encoding: 'utf8'}
)
const state = inspect.stdout?.trim()
if (state && !/^running restarts=0 /.test(state))
  console.log(`::warning::${label} died during the job: ${state}`)

// The post step cannot tell whether the job failed, so the logs always print, folded.
const tail = input('logs') || '300'
if (tail !== '0') {
  console.log(`::group::${label} logs`)
  spawnSync('docker', ['logs', '--tail', tail, id], {stdio: 'inherit'})
  console.log('::endgroup::')
}

spawnSync('docker', ['rm', '--force', '--volumes', id], {stdio: ['ignore', 'ignore', 'inherit']})
