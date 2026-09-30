// Refuses a release type the branch does not allow, e.g. a minor from release-*.
// verifyRelease, because verifyConditions runs before nextRelease exists.
module.exports = {
  async verifyRelease(pluginConfig, context) {
    const {nextRelease, branch} = context
    if (!nextRelease || !branch?.name) return

    for (const condition of pluginConfig.whitelist || []) {
      if (!new RegExp(condition.baseBranch).test(branch.name)) continue
      if (condition.types.includes(nextRelease.type)) continue

      const {default: SemanticReleaseError} = await import('@semantic-release/error')
      throw new SemanticReleaseError(
        `The '${nextRelease.type}' release type is not allowed on '${branch.name}'.`,
        'ERELEASETYPENOTALLOWED',
        `Branches matching '${condition.baseBranch}' only allow ` +
          `${condition.types.map((t) => `'${t}'`).join(', ')} releases. ` +
          `Change the commit messages so they make one.`
      )
    }
  }
}
