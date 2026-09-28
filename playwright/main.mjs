import {spawn, spawnSync} from 'node:child_process'
import {chmodSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'
import {Outbox, childEnv, config, containerCommand, installBrowsers, scriptCommand} from './run.mjs'
import {uploadArtifact} from './upload.mjs'

let cfg, outbox, cmd
try {
  cfg = config()
  outbox = new Outbox(cfg, uploadArtifact)
  if (cfg.mode === 'script') {
    const browsers = installBrowsers(cfg, childEnv(process.env))
    cmd = scriptCommand(cfg, process.env, browsers)
    console.log(`playwright: ${cfg.run}`)
  } else {
    // The container may run as another user, and it writes into the outbox.
    chmodSync(cfg.outbox, 0o777)
    let networks = []
    if (!cfg.container.network) {
      const ls = spawnSync('docker', ['network', 'ls', '--format', '{{.Name}}'], {encoding: 'utf8'})
      if (ls.status !== 0) throw new Error(`docker network ls exited with ${ls.status}`)
      networks = ls.stdout.split('\n')
    }
    cmd = containerCommand(cfg, process.env, networks)
    const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)
    console.log(`playwright: docker ${cmd.args.map(quote).join(' ')}`)
  }
} catch (err) {
  console.log(`::error::playwright: ${err.message}`)
  process.exit(1)
}

const child = spawn(cmd.command, cmd.args, {...cmd.options, stdio: 'inherit'})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
const exited = new Promise((resolve) => {
  child.on('error', (err) => {
    console.log(`::error::playwright: ${err.message}`)
    resolve(1)
  })
  child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
})

// Upload failed attempts while the tests still run, so their traces can be
// opened long before a slow suite ends.
let code = null
exited.then((c) => (code = c))
while (code === null) {
  await outbox.sweep()
  await Promise.race([exited, sleep(1000)])
}
await outbox.sweep()
outbox.writeSummary()

if (code !== 0) {
  if (!outbox.seen.size) {
    console.log('::notice::playwright: no failed attempt reached the outbox. Add the reporter to playwright.config: ' +
      'reporter: [...(process.env.PLAYWRIGHT_STREAM_REPORTER ? [[process.env.PLAYWRIGHT_STREAM_REPORTER]] : []), ["list"]]')
  }
  console.log(`::error::playwright: the tests exited with ${code}`)
}
process.exit(code)
