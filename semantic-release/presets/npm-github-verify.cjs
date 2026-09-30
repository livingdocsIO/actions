module.exports = {
  plugins: [
    '@semantic-release/commit-analyzer',
    '@semantic-release/release-notes-generator',
    require.resolve('../plugins/build-info.cjs'),
    [
      require.resolve('../plugins/whitelist.cjs'),
      {whitelist: [{baseBranch: '^release-', types: ['patch']}]}
    ],
    '@semantic-release/npm',
    require.resolve('../plugins/prepack.cjs'),
    '@semantic-release/github'
  ]
}
