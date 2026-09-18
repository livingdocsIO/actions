module.exports = {
  plugins: [
    '@semantic-release/commit-analyzer',
    '@semantic-release/release-notes-generator',
    require.resolve('../plugins/build-info.cjs'),
    '@semantic-release/npm',
    require.resolve('../plugins/prepack.cjs'),
    '@semantic-release/github'
  ]
}
