import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'

const OWN = '@livingdocs/semantic-release-presets/'
const PRESETS = {
  github: {npm: false, patchOnly: false},
  'github-verify': {npm: false, patchOnly: true},
  'npm-github': {npm: true, patchOnly: false},
  'npm-github-verify': {npm: true, patchOnly: true}
}

// package.json `release`, as the semantic-release action took it, in relcut
// settings: the preset decides npm and patch-only release-* branches, the
// branch's channel the dist-tag, tagFormat the tag prefix.
export function fromRelease(release, branch) {
  const plan = {settings: {}, patchOnly: false}
  if (release === undefined) return plan
  if (!release || typeof release !== 'object' || Array.isArray(release)) {
    throw new Error('package.json release must be an object')
  }

  let npm = false
  for (const [key, value] of Object.entries(release)) {
    if (key === 'extends') {
      const preset = typeof value === 'string' && value.startsWith(OWN) && PRESETS[value.slice(OWN.length)]
      if (!preset) {
        throw new Error(`package.json release.extends ${JSON.stringify(value)} is none of our presets: ${Object.keys(PRESETS).map((p) => OWN + p).join(', ')}`)
      }
      npm = preset.npm
      plan.patchOnly = preset.patchOnly
    } else if (key === 'branches') {
      const branches = (Array.isArray(value) ? value : [value]).map(branchOf)
      plan.settings.BRANCHES = branches.map((b) => b.name).join(' ')
      const channel = branches.find((b) => b.name === branch)?.channel
      if (channel) plan.settings.NPM_TAG = channel
    } else if (key === 'tagFormat') {
      const prefix = typeof value === 'string' && value.endsWith('${version}') && value.slice(0, -'${version}'.length)
      if (prefix === false || prefix.includes('${')) {
        throw new Error(`package.json release.tagFormat ${JSON.stringify(value)} must be a prefix and \${version}, e.g. "v\${version}"`)
      }
      plan.settings.TAG_PREFIX = prefix
    } else if (key === 'npmPublish') {
      if (typeof value !== 'boolean') throw new Error('package.json release.npmPublish must be true or false')
    } else {
      throw new Error(`package.json release.${key} is not supported, relcut takes extends, branches, tagFormat and npmPublish`)
    }
  }
  if (npm && release.npmPublish !== false) plan.settings.PUBLISH = 'npm'
  return plan
}

function branchOf(branch) {
  if (typeof branch === 'string') return {name: branch}
  if (!branch || typeof branch.name !== 'string') {
    throw new Error(`package.json release.branches ${JSON.stringify(branch)} has no name`)
  }
  if (branch.prerelease || branch.range) {
    throw new Error(`package.json release.branches ${branch.name}: relcut makes no prereleases or ranges`)
  }
  return {name: branch.name, channel: typeof branch.channel === 'string' ? branch.channel : undefined}
}

// The -verify presets allowed only patches on release-* branches: the major and
// minor of the branch's newest version tag.
export function patchConstraint({cwd, tagPrefix = 'v', git = runGit}) {
  const tag = git(cwd, ['describe', '--tags', '--abbrev=0', '--match', `${tagPrefix}[0-9]*`, 'HEAD'])
  const match = tag && tag.slice(tagPrefix.length).match(/^(\d+)\.(\d+)\.\d+$/)
  return match ? `${match[1]}.${match[2]}` : ''
}

function runGit(cwd, args) {
  const res = spawnSync('git', args, {cwd, encoding: 'utf8'})
  return res.status === 0 ? res.stdout.trim() : ''
}

export function atLeast(version, minimum) {
  const a = version.replace(/^v/, '').split('.').map(Number)
  const b = minimum.split('.').map(Number)
  for (let i = 0; i < b.length; i++) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]
  }
  return true
}

// A tag pushed with the runner's App token starts the tag workflows, one pushed
// with the job token does not. The runner hands it out through gha-token; the
// files are where older runners parked it.
export function githubToken({token, jobToken, stateDir, repository, ghaToken = readGhaToken}) {
  if (token) return token
  const name = repository.split('/')[1].toLowerCase()
  const fromRunner = ghaToken(name)
  if (fromRunner) return fromRunner
  for (const file of [join(stateDir, 'tokens/github', name), join(stateDir, 'app-token')]) {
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
