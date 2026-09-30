import {spawnSync} from 'node:child_process'
import {appendFileSync, readFileSync} from 'node:fs'
import {delimiter, join} from 'node:path'
import {install, SetupError, writeNpmrc} from './install.mjs'

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
const append = (file, lines) =>
  appendFileSync(process.env[file], lines.map((l) => `${l}\n`).join(''))

try {
  const node = await install({
    nodeVersion: input('node-version'),
    nodeVersionFile: input('node-version-file')
  })
  append('GITHUB_PATH', [node.bin])
  append('GITHUB_OUTPUT', [
    `node-version=${node.version}`,
    `pointer-compression=${node.pointerCompression}`
  ])
  const npm = spawnSync(join(node.bin, 'npm'), ['--version'], {
    env: {...process.env, PATH: `${node.bin}${delimiter}${process.env.PATH}`},
    encoding: 'utf8'
  })
  console.log(`node ${node.version}, npm ${npm.stdout.trim()}`)

  const npmrc = writeNpmrc()
  if (npmrc) append('GITHUB_ENV', [`NPM_CONFIG_GLOBALCONFIG=${npmrc}`])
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
