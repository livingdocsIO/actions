import {spawn, spawnSync} from 'node:child_process'
import {appendFileSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {buildRun, imageName, input, pickJobNetwork, serviceEntry} from './args.mjs'

const names = [
  'image',
  'name',
  'network',
  'ports',
  'volumes',
  'env',
  'options',
  'command',
  'detach',
  'stop-timeout'
]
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
if (run.detach) detached()
else foreground()

function detached() {
  const result = spawnSync('docker', run.args, {
    env: {...process.env, ...run.env},
    stdio: ['ignore', 'pipe', 'inherit'],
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
  const id = result.stdout.trim()
  console.log(`container: started ${id.slice(0, 12)}`)
  appendFileSync(process.env.GITHUB_STATE, `id=${id}\n`)
  const inspect = spawnSync(
    'docker',
    ['inspect', '--format', '{{json .NetworkSettings.Ports}}', id],
    {encoding: 'utf8'}
  )
  const ports = inspect.status === 0 ? JSON.parse(inspect.stdout) : {}
  const services = serviceEntry(run.name, id, inputs.network, ports)
  appendFileSync(process.env.GITHUB_OUTPUT, `id=${id}\nservices=${JSON.stringify(services)}\n`)
}

// A cancelled job's runner signals this process alone, never the docker CLI, and SIGKILLs it
// 10 s after its SIGINT. `docker stop` outlives this process, and SIGKILLs a PID 1 that ignores
// its stop signal, as `sh -c` does.
function foreground() {
  const timeout = inputs['stop-timeout'] || '5'
  if (!/^\d+$/.test(timeout)) {
    console.log(`::error::container: stop-timeout is seconds, got ${timeout}`)
    process.exit(1)
  }
  const label = inputs.name || imageName(inputs.image)
  const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'container-'))
  const cidfile = path.join(dir, 'cid')
  const child = spawn('docker', ['run', '--cidfile', cidfile, ...run.args.slice(1)], {
    env: {...process.env, ...run.env},
    stdio: 'inherit'
  })
  let stopping = false
  let exited = false
  const cid = () => {
    try {
      return readFileSync(cidfile, 'utf8').trim()
    } catch {
      return ''
    }
  }
  // While the image still pulls there is no container to stop yet.
  const stopOnce = () => {
    const id = cid()
    if (id) {
      spawn('docker', ['stop', '--time', timeout, id], {
        detached: true,
        stdio: ['ignore', 'ignore', 'inherit']
      }).unref()
    } else if (!exited) setTimeout(stopOnce, 200)
  }
  const stop = (signal) => {
    if (stopping) return
    stopping = true
    console.log(`container: ${signal}, stopping ${label} (docker stop --time ${timeout})`)
    stopOnce()
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
  child.on('error', (err) => {
    console.log(`::error::container: ${err.message}`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    exited = true
    rmSync(dir, {recursive: true, force: true})
    const status = code ?? 128 + (os.constants.signals[signal] ?? 0)
    if (stopping) console.log(`container: ${label} stopped, exit ${status}`)
    else if (status !== 0) {
      console.log(`::error::container: docker run ${inputs.image} exited with ${status}`)
    }
    process.exit(status)
  })
}
