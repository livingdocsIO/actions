import {spawnSync} from 'node:child_process'
import {appendFileSync} from 'node:fs'
import {buildRun, input, pickJobNetwork, serviceEntry} from './args.mjs'

const names = ['image', 'name', 'network', 'ports', 'volumes', 'env', 'options', 'command', 'detach']
const inputs = Object.fromEntries(names.map((n) => [n, input(n)]))

let run
try {
  if (!inputs.network) {
    const ls = spawnSync('docker', ['network', 'ls', '--format', '{{.Name}}'], {encoding: 'utf8'})
    if (ls.status !== 0) throw new Error(`docker network ls exited with ${ls.status}`)
    inputs.network = pickJobNetwork(ls.stdout.split('\n'))
    if (inputs.network) console.log(`container: joining the job network ${inputs.network}`)
  }
  run = buildRun(inputs, process.env.GITHUB_WORKSPACE ?? process.cwd())
} catch (err) {
  console.log(`::error::container: ${err.message}`)
  process.exit(1)
}

const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)
console.log(`docker ${run.args.map(quote).join(' ')}`)
const result = spawnSync('docker', run.args, {
  env: {...process.env, ...run.env},
  stdio: run.detach ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  encoding: 'utf8'
})

if (result.error) {
  console.log(`::error::container: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  console.log(`::error::container: docker run ${inputs.image} exited with ${result.status}`)
  process.exit(result.status ?? 1)
}

if (run.detach) {
  const id = result.stdout.trim()
  console.log(`container: started ${id.slice(0, 12)}`)
  appendFileSync(process.env.GITHUB_STATE, `id=${id}\n`)
  const inspect = spawnSync('docker', ['inspect', '--format', '{{json .NetworkSettings.Ports}}', id], {encoding: 'utf8'})
  const ports = inspect.status === 0 ? JSON.parse(inspect.stdout) : {}
  const key = inputs.name || inputs.image.split('/').pop().split(':')[0]
  const services = serviceEntry(key, id, inputs.network, ports)
  appendFileSync(process.env.GITHUB_OUTPUT, `id=${id}\nservices=${JSON.stringify(services)}\n`)
}
