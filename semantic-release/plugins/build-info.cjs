// Records the CI run that released a package in its package.json, under `ci`
// or pluginConfig.keyName, right before @semantic-release/npm packs it.
const path = require('node:path')
const fs = require('node:fs/promises')

module.exports = {
  async prepare(pluginConfig, context) {
    const packageFile = path.resolve(context.cwd, 'package.json')
    const packageJson = JSON.parse(await fs.readFile(packageFile, 'utf8'))
    packageJson[pluginConfig.keyName || 'ci'] = {
      ...context.envCi,
      date: new Date().toISOString()
    }
    await fs.writeFile(packageFile, JSON.stringify(packageJson, null, 2))
  }
}
