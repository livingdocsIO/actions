module.exports = {
  plugins: [
    '@semantic-release/commit-analyzer',
    '@semantic-release/release-notes-generator',
    require.resolve('../plugins/build-info.cjs'),
    '@semantic-release/npm',
    '@semantic-release/github'
  ]
}
