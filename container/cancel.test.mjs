import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {test} from 'node:test'

const docker = spawnSync('docker', ['version'], {stdio: 'ignore'}).status === 0

// The runner cancels a step by signalling its node process, never the docker CLI under it.
test(
  'a cancelled foreground container is stopped, not left running',
  {skip: !docker && 'no docker'},
  async () => {
    const name = `container-cancel-test-${process.pid}`
    const step = spawn(process.execPath, ['main.mjs'], {
      cwd: import.meta.dirname,
      env: {
        ...process.env,
        INPUT_IMAGE: 'busybox:1.37',
        INPUT_DETACH: 'false',
        INPUT_NETWORK: 'none',
        INPUT_OPTIONS: `--name ${name}`,
        // sh as PID 1 ignores SIGTERM: only the timeout's SIGKILL ends it.
        INPUT_COMMAND: "sh -c 'echo started; sleep 600'",
        'INPUT_STOP-TIMEOUT': '1'
      },
      stdio: ['ignore', 'pipe', 'inherit']
    })
    try {
      let out = ''
      await new Promise((resolve, reject) => {
        step.stdout.on('data', (d) => {
          out += d
          if (out.includes('started')) resolve()
        })
        step.on('exit', () => reject(new Error(`exited before the container started: ${out}`)))
      })
      const t0 = Date.now()
      step.kill('SIGINT')
      const code = await new Promise((resolve) => step.on('exit', resolve))
      const ms = Date.now() - t0
      assert.equal(code, 137, out)
      assert.ok(ms < 8000, `took ${ms} ms`)
      assert.notEqual(
        spawnSync('docker', ['inspect', name], {stdio: 'ignore'}).status,
        0,
        'the container is still there'
      )
    } finally {
      step.kill('SIGKILL')
      spawnSync('docker', ['rm', '--force', name], {stdio: 'ignore'})
    }
  }
)
