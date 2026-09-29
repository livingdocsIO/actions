// Runs the package's prepack script, the one lifecycle script the release
// keeps: npm_config_ignore_scripts skips all others. It runs in the prepare
// step after @semantic-release/npm has written the new version, so a manifest
// or readme it generates carries it. npm run still runs the named script with
// ignore-scripts set, only not its pre and post hooks.
//
// The script gets none of the release's credentials in its env.
const {spawnSync} = require('node:child_process')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')

const CREDENTIALS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GIT_CREDENTIALS',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'NPM_ID_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL'
]

const withoutCredentials = (env) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !CREDENTIALS.includes(key)))

module.exports = {
  withoutCredentials,

  async prepare(pluginConfig, {cwd, env, logger}) {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
    if (!pkg.scripts?.prepack) return

    logger.log('Running the prepack script')
    const run = spawnSync('npm', ['run', 'prepack'], {cwd, env: withoutCredentials(env), stdio: 'inherit'})
    if (run.status === 0) return

    const {default: SemanticReleaseError} = await import('@semantic-release/error')
    throw new SemanticReleaseError(
      `The prepack script failed with ${run.error?.message ?? `exit code ${run.status}`}.`,
      'EPREPACK',
      'The release runs the prepack script only; build everything else before the release step.'
    )
  }
}
