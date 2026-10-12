import {appendFileSync, readFileSync} from 'node:fs'
import {join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {checkEngines, enginesReport, loadSemver} from './engines.mjs'
import {checkLicenses, licensesReport, queryTree} from './licenses.mjs'
import {readPolicy, report} from './policy.mjs'

export const CHECKS = ['engine', 'license']

export function parseChecks(value = '') {
  const checks = [...new Set(value.split(',').map((check) => check.trim()))].filter(Boolean)
  const unknown = checks.filter((check) => !CHECKS.includes(check))
  if (!checks.length || unknown.length) {
    throw new Error(`check takes a list of ${CHECKS.join(', ')}, got '${value}'`)
  }
  return checks
}

export function run(env = process.env, cwd = process.cwd()) {
  const {CHECK, CONFIG, STRICT, DEPS_DIR} = env
  const workspace = env.GITHUB_WORKSPACE ?? cwd
  const checks = parseChecks(CHECK)
  if (!['true', 'false'].includes(STRICT)) {
    throw new Error(`strict must be true or false, got '${STRICT}'`)
  }

  const configPath = resolve(workspace, CONFIG)
  const config = relative(workspace, configPath)
  const policy = readPolicy(configPath)
  const shared = {
    strict: STRICT === 'true',
    config,
    file: relative(workspace, join(cwd, 'package-lock.json'))
  }

  const results = checks.map((check) => {
    if (check === 'engine') {
      const {violations, suggestions} = checkEngines({
        lock: JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8')),
        policy,
        semver: loadSemver(DEPS_DIR || undefined),
        config
      })
      return report({...enginesReport, violations, suggestions, ...shared})
    }
    const {violations} = checkLicenses({tree: queryTree(cwd), policy, config})
    return report({...licensesReport, violations, ...shared})
  })

  return {
    log: results.map((result) => result.log).join('\n\n'),
    summary: results.map((result) => result.summary).join(''),
    violations: results.reduce((sum, result) => sum + result.violations, 0),
    blocking: results.reduce((sum, result) => sum + result.blocking, 0),
    failed: results.some((result) => result.failed)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = run()
    console.log(result.log)
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary)
    }
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `violations=${result.violations}\nblocking=${result.blocking}\n`
      )
    }
    process.exitCode = result.failed ? 1 : 0
  } catch (error) {
    console.log(`::error::dependency-policy: ${error.message.replaceAll('\n', ' ')}`)
    process.exitCode = 1
  }
}
