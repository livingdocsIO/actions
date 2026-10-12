import {createRequire} from 'node:module'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {byScopeAndName, findPattern} from './policy.mjs'

export function loadSemver(dir = fileURLToPath(new URL('.', import.meta.url))) {
  return createRequire(join(dir, 'package.json'))('semver')
}

// Mirrors npm: `!value` excludes, and any plain value restricts to the listed
// ones. A missing field matches everything.
export function allows(values, value) {
  if (!values) return true
  const list = [values].flat()
  if (list.includes(`!${value}`)) return false
  const allowed = list.filter((v) => !v.startsWith('!'))
  return !allowed.length || allowed.includes(value)
}

function packageName(location, entry) {
  if (entry.name) return entry.name
  const marker = 'node_modules/'
  return location.slice(location.lastIndexOf(marker) + marker.length)
}

// Flags dependencies whose `engines.node` does not cover every Node version
// the package supports. Reads the lockfile only, nothing has to be installed.
export function checkEngines({lock, policy, semver, config}) {
  const {platforms, exceptions = {}} = policy.engines ?? {}
  if (!platforms?.length) throw new Error(`${config} has no \`engines.platforms\` to check against`)
  if (!lock.packages) {
    throw new Error('package-lock.json has no `packages`, it needs lockfileVersion 2 or newer')
  }

  const supported = lock.packages['']?.engines?.node
  if (!supported) {
    throw new Error('package.json has no `engines.node` to check the dependencies against')
  }

  const supportedClauses = supported.split('||').map((clause) => clause.trim())
  const exceptionPatterns = Object.keys(exceptions)
  const installsOnPlatforms = (entry) =>
    platforms.some(({os, cpu}) => allows(entry.os, os) && allows(entry.cpu, cpu))

  const violations = []
  const suggestions = {key: 'engines.exceptions', entries: {}}

  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!location) continue
    if (!installsOnPlatforms(entry)) continue

    const name = packageName(location, entry)
    const required = entry.engines?.node ?? null
    const dev = entry.dev === true
    const pattern = findPattern(name, exceptionPatterns)

    if (pattern) {
      // Re-review an exception when the package changes its engines range.
      const reviewed = exceptions[pattern].node ?? null
      if (reviewed !== required) {
        const now = required ? `requires "${required}"` : 'declares no engines range'
        violations.push({
          name,
          version: entry.version,
          required,
          uncovered: '',
          dev,
          message: `is excepted as "${reviewed}" but now ${now} — re-review the exception in ${config}`
        })
      }
      continue
    }

    if (!required) continue
    if (semver.subset(supported, required, {loose: true})) continue

    const uncovered =
      supportedClauses
        .filter((clause) => !semver.subset(clause, required, {loose: true}))
        .join(' || ') || supported

    violations.push({
      name,
      version: entry.version,
      required,
      uncovered,
      dev,
      message: `requires node ${required}, which does not cover our ${uncovered}`
    })
    if (!dev) suggestions.entries[name] = {node: required, reason: ''}
  }

  return {violations: violations.sort(byScopeAndName), suggestions}
}

export const enginesReport = {
  title: 'Engines check',
  columns: [
    {header: 'Requires', value: (v) => `\`${v.required ?? 'none'}\``},
    {header: 'Not covered for', value: (v) => (v.uncovered ? `\`${v.uncovered}\`` : '')}
  ],
  // devDependencies are not installed by consumers, so they say nothing
  // about the Node version this package requires of them.
  blocks: (violation) => !violation.dev
}
