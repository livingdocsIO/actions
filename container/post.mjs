import {spawnSync} from 'node:child_process'
import {imageName, input} from './args.mjs'

const id = process.env.STATE_id
if (!id) process.exit(0)

// The post step cannot tell whether the job failed, so the logs always print, folded.
const tail = input('logs') || '300'
if (tail !== '0') {
  console.log(`::group::${input('name') || imageName(input('image'))} logs`)
  spawnSync('docker', ['logs', '--tail', tail, id], {stdio: 'inherit'})
  console.log('::endgroup::')
}

spawnSync('docker', ['rm', '--force', '--volumes', id], {stdio: ['ignore', 'ignore', 'inherit']})
