import {appendFileSync, readFileSync} from 'node:fs'
import {join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {checkEngines, enginesReport, loadSemver} from './engines.mjs'
import {checkLicenses, licensesReport, queryTree} from './licenses.mjs'
import {readPolicy, report} from './policy.mjs'

export const CHECKS = ['engines', 'licenses']

export function run(env = process.env, cwd = process.cwd()) {
  const {CHECK, CONFIG, STRICT, DEPS_DIR} = env
  const workspace = env.GITHUB_WORKSPACE ?? cwd
  if (!CHECKS.includes(CHECK)) {
    throw new Error(`check must be one of ${CHECKS.join(', ')}, got '${CHECK}'`)
  }
  if (!['true', 'false'].includes(STRICT)) {
    throw new Error(`strict must be true or false, got '${STRICT}'`)
  }

  const configPath = resolve(workspace, CONFIG)
  const config = relative(workspace, configPath)
  const policy = readPolicy(configPath)
  const file = relative(workspace, join(cwd, 'package-lock.json'))

  const {violations, suggestions} =
    CHECK === 'engines'
      ? checkEngines({
          lock: JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8')),
          policy,
          semver: loadSemver(DEPS_DIR || undefined),
          config
        })
      : checkLicenses({tree: queryTree(cwd), policy, config})

  return report({
    ...(CHECK === 'engines' ? enginesReport : licensesReport),
    violations,
    suggestions,
    strict: STRICT === 'true',
    config,
    file
  })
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
