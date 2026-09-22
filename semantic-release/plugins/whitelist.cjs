// Refuses a release whose type the branch does not allow, e.g. a minor release
// from a release-* branch.
//
// In the livingdocs/semantic-release image this hook was named verifyCondition,
// which semantic-release never calls, so it never ran. It is verifyRelease now:
// verifyConditions runs before the commits are analyzed and has no nextRelease
// to check yet. The branch is context.branch, the one being released, not the
// first entry of options.branches the image read. verifyRelease also runs in
// dry-run mode, so a dry run shows the refusal too.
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
