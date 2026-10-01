import {spawnSync} from 'node:child_process'
import {existsSync, readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'

const PRESETS = ['github', 'github-verify', 'npm-github', 'npm-github-verify']

export function atLeast(version, minimum) {
  const a = version.split('.').map(Number)
  const b = minimum.split('.').map(Number)
  for (let i = 0; i < b.length; i++) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]
  }
  return true
}

// semantic-release accepts ^22.14.0 || >=24.10.0, and npm 11.5.1 is the first
// to publish through npm trusted publishing.
export function canRelease(node, npm) {
  node = node.replace(/^v/, '')
  const nodeOk = node.startsWith('22.') ? atLeast(node, '22.14.0') : atLeast(node, '24.10.0')
  return nodeOk && atLeast(npm, '11.5.1')
}

export function dryRunArgs(dryRun) {
  if (dryRun === 'true') return ['--dry-run']
  if (dryRun === 'false') return []
  throw new Error(`dry-run must be true or false, not '${dryRun}'`)
}

const EXTENSIONS = ['', '.json', '.yaml', '.yml', '.js', '.ts', '.cjs', '.mjs']
const CONFIG_FILES = [
  ...EXTENSIONS.flatMap((ext) => [`.releaserc${ext}`, `.config/releaserc${ext}`]),
  ...['.js', '.ts', '.cjs', '.mjs'].map((ext) => `release.config${ext}`)
]

export const configFiles = (cwd) => CONFIG_FILES.filter((file) => existsSync(join(cwd, file)))

// @semantic-release/npm prefers every node_modules/.bin up to /, so a local npm or
// node there would publish instead of ours.
export function localBins(cwd) {
  const found = []
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const bin of ['npm', 'node']) {
      const file = join(dir, 'node_modules/.bin', bin)
      if (existsSync(file)) found.push(file)
    }
    if (dir === dirname(dir)) return found
  }
}

const OWN = '@livingdocs/semantic-release-presets/'
const STEPS = [
  'verifyConditions',
  'analyzeCommits',
  'verifyRelease',
  'generateNotes',
  'prepare',
  'publish',
  'addChannel',
  'success',
  'fail'
]
const USE_PRESET =
  `set "extends" to one of our presets instead:\n` +
  `  ${OWN}npm-github-verify  npm + GitHub release, only patches on release-* branches\n` +
  `  ${OWN}npm-github         npm + GitHub release\n` +
  `  ${OWN}github-verify      GitHub release, only patches on release-* branches\n` +
  `  ${OWN}github             GitHub release\n` +
  `and "npmPublish": false to skip the npm publish`

// The only keys release may set; any other could load code the action does not pin.
const KEYS = {
  extends: (v) =>
    typeof v === 'string' && v.startsWith(OWN) && PRESETS.includes(v.slice(OWN.length))
      ? ''
      : USE_PRESET,
  branches: () => '',
  tagFormat: (v) => (typeof v === 'string' ? '' : 'must be a string, e.g. "v${version}"'),
  npmPublish: (v) => (typeof v === 'boolean' ? '' : 'must be true or false')
}

function problem(key, value) {
  if (KEYS[key]) return KEYS[key](value)
  if (key === 'plugins' || STEPS.includes(key)) return `loads plugins, ${USE_PRESET}`
  if (key === 'branch')
    return `was removed in semantic-release 16, write "branches": [${JSON.stringify(value)}]`
  return `is not supported, remove it; release may set ${Object.keys(KEYS).join(', ')}`
}

export function releasePlan(release, preset) {
  if (preset && !PRESETS.includes(preset)) throw new Error(`unknown preset '${preset}'`)
  if (
    release !== undefined &&
    (!release || typeof release !== 'object' || Array.isArray(release))
  ) {
    throw new Error('package.json release must be an object')
  }
  release ??= {}

  const problems = Object.entries(release).flatMap(([key, value]) => {
    const text = problem(key, value)
    return text
      ? [`release.${key} ${JSON.stringify(value)}\n  ${text.replaceAll('\n', '\n  ')}`]
      : []
  })
  if (problems.length) throw new Error(`package.json ${problems.join('\n')}`)

  if (release.extends) {
    return {
      warnings: preset
        ? [`preset ${preset} ignored, package.json release extends ${release.extends}`]
        : []
    }
  }
  if (!preset)
    throw new Error(`no preset: set the preset input, or in package.json release ${USE_PRESET}`)
  return {preset, warnings: []}
}

// A tag pushed with the runner's App token triggers the tag workflows, one pushed
// with the job token would not. The runner hands it out through gha-token; the
// files are where older runners parked it.
export function githubToken({token, jobToken, stateDir, repository, ghaToken = readGhaToken}) {
  if (token) return token
  const fromRunner = ghaToken(repository.split('/')[1].toLowerCase())
  if (fromRunner) return fromRunner
  const files = [
    join(stateDir, 'tokens/github', repository.split('/')[1].toLowerCase()),
    join(stateDir, 'app-token')
  ]
  for (const file of files) {
    try {
      const parked = readFileSync(file, 'utf8').trim()
      if (parked) return parked
    } catch {}
  }
  return jobToken
}

function readGhaToken(name) {
  const got = spawnSync('gha-token', ['get', name], {encoding: 'utf8'})
  return got.status === 0 ? got.stdout.trim() : ''
}
