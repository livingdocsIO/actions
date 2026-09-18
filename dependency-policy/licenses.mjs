import {execFileSync} from 'node:child_process'
import {byScopeAndName, findPattern} from './policy.mjs'

// package-lock.json carries no license data, so this needs the installed tree.
export function queryTree(cwd) {
  return JSON.parse(
    execFileSync('npm', ['query', '*'], {cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024})
  )
}

export function declaredLicense(pkg) {
  if (typeof pkg.license === 'string') return pkg.license
  if (pkg.license?.type) return pkg.license.type
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(' OR ')
  return null
}

// Resolves an SPDX expression against the allowlist: `OR` passes when any
// operand is allowed, `AND` only when all of them are.
export function isAllowed(expression, allow) {
  if (!expression) return false
  const cleaned = expression.replace(/[()]/g, ' ').trim()
  if (/ OR /i.test(cleaned)) return cleaned.split(/ OR /i).some((e) => isAllowed(e, allow))
  if (/ AND /i.test(cleaned)) return cleaned.split(/ AND /i).every((e) => isAllowed(e, allow))
  return allow.includes(cleaned.split(/ WITH /i)[0].trim())
}

// Flags installed dependencies whose license is neither on the allowlist nor
// recorded as a reviewed exception.
export function checkLicenses({tree, policy, config}) {
  const {allow, exceptions = {}} = policy.licenses ?? {}
  if (!allow?.length) throw new Error(`${config} has no \`licenses.allow\` list`)
  const exceptionPatterns = Object.keys(exceptions)

  // Without this, a job that forgot `npm ci` would pass on an empty tree.
  const root = tree.find((pkg) => !pkg.location)
  const declared = Object.keys({...root?.dependencies, ...root?.devDependencies})
  if (declared.length && !tree.some((pkg) => pkg.location)) {
    throw new Error('no dependencies are installed, run `npm ci` before the license check')
  }

  const violations = []
  for (const pkg of tree) {
    if (!pkg.location) continue // the root package itself
    if (pkg.name?.startsWith('@livingdocs/')) continue

    const license = declaredLicense(pkg)
    const dev = pkg.dev === true
    const pattern = findPattern(pkg.name, exceptionPatterns)

    if (pattern) {
      // Re-review an exception when the package relicenses under it.
      const reviewed = exceptions[pattern].license ?? null
      if (reviewed !== license) {
        violations.push({
          name: pkg.name,
          version: pkg.version,
          license,
          dev,
          message: `is excepted as "${reviewed}" but now declares "${license}" — re-review the exception in ${config}`
        })
      }
      continue
    }

    if (isAllowed(license, allow)) continue

    violations.push({
      name: pkg.name,
      version: pkg.version,
      license,
      dev,
      message: license
        ? `declares "${license}", which is not on the allowlist`
        : 'declares no license'
    })
  }

  return {violations: violations.sort(byScopeAndName)}
}

export const licensesReport = {
  title: 'License check',
  columns: [{header: 'License', value: (v) => `\`${v.license ?? 'none'}\``}]
}
