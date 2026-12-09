import {spawnSync} from 'node:child_process'
import {appendFileSync, readFileSync} from 'node:fs'
import {delimiter, join} from 'node:path'
import {install, installNpm, SetupError, writeNpmrc} from './install.mjs'
import {flag, npmInstall} from './npm-install.mjs'

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
const append = (file, lines) =>
  appendFileSync(process.env[file], lines.map((l) => `${l}\n`).join(''))

try {
  const installs = flag('install', input('install'))
  const ignoreScripts = flag('ignore-scripts', input('ignore-scripts'))
  const node = await install({
    nodeVersion: input('node-version'),
    nodeVersionFile: input('node-version-file')
  })
  const npm = await installNpm({npmVersion: input('npm-version'), node})
  // The runner puts later GITHUB_PATH lines first.
  append('GITHUB_PATH', npm ? [node.bin, npm.bin] : [node.bin])
  const bins = npm ? [npm.bin, node.bin] : [node.bin]
  const npmVersion = spawnSync(join(bins[0], 'npm'), ['--version'], {
    env: {...process.env, PATH: [...bins, process.env.PATH].join(delimiter)},
    encoding: 'utf8'
  }).stdout.trim()
  append('GITHUB_OUTPUT', [
    `node-version=${node.version}`,
    `npm-version=${npmVersion}`,
    `pointer-compression=${node.pointerCompression}`
  ])
  console.log(`node ${node.version}, npm ${npmVersion}`)

  const npmrc = writeNpmrc()
  if (npmrc) append('GITHUB_ENV', [`NPM_CONFIG_GLOBALCONFIG=${npmrc}`])
  if (installs) {
    await npmInstall({
      bins,
      npmrc,
      token: input('npm-token') || process.env.NPM_TOKEN || '',
      ignoreScripts,
      workingDirectory: input('working-directory')
    })
  }
} catch (err) {
  console.log(`::error::setup-node: ${err instanceof SetupError ? err.message : err.stack}`)
  process.exit(1)
}

const file = join(process.env.GITHUB_WORKSPACE ?? process.cwd(), 'package.json')
let json = '{}'
try {
  json = JSON.stringify(JSON.parse(readFileSync(file, 'utf8')))
} catch {}
append('GITHUB_OUTPUT', ['package-json<<PACKAGE_JSON_EOF', json, 'PACKAGE_JSON_EOF'])
if (json !== '{}') {
  const pkg = JSON.parse(json) ?? {}
  append('GITHUB_ENV', [
    `npm_package_json=${file}`,
    `npm_package_name=${pkg.name || ''}`,
    `npm_package_version=${pkg.version || ''}`
  ])
}
