import {readFileSync} from 'node:fs'

export function readPolicy(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`no policy file at ${file}`)
    throw error
  }
  return JSON.parse(text)
}

// Patterns are exact names, optionally ending in `*` to cover a family of
// platform-specific packages (`@img/sharp-libvips-*`).
export function findPattern(name, patterns) {
  return patterns.find((pattern) => {
    if (!pattern.endsWith('*')) return pattern === name
    return name.startsWith(pattern.slice(0, -1))
  })
}

export const byScopeAndName = (a, b) =>
  Number(a.dev) - Number(b.dev) || a.name.localeCompare(b.name)

// A workflow command ends at the first newline and treats % as an escape.
const escapeData = (text) =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')

// A literal pipe breaks a table cell even inside a code span.
const escapeCell = (cell) => String(cell).replace(/\|/g, '\\|')

// `blocks` marks which violations can fail the check. The rest are always
// reported, but never fail it. `suggestions` offers `entries` ready to paste
// under `key` in the policy file.
export function report({
  title,
  violations,
  strict,
  columns,
  blocks = () => true,
  suggestions,
  config,
  file
}) {
  const lines = violations.map((violation) => {
    const severity = strict && blocks(violation) ? 'error' : 'warning'
    const message = `${violation.name}@${violation.version}: ${violation.message}`
    return `::${severity} file=${file}::${escapeData(message)}`
  })

  if (!violations.length) {
    lines.push(`${title}: no violations.`)
  } else {
    lines.push(`\n${title}: ${violations.length} violation(s).`)
    for (const violation of violations) {
      lines.push(`  ${violation.name}@${violation.version} — ${violation.message}`)
    }
  }

  const suggested = formatSuggestions(suggestions, config)
  if (suggested) lines.push(`\n${suggested.intro}\n${suggested.json}`)

  const blocking = violations.filter(blocks).length
  return {
    log: lines.join('\n'),
    summary: buildSummary({title, violations, strict, columns, blocks, suggested}),
    violations: violations.length,
    blocking,
    failed: strict && blocking > 0
  }
}

// The JSON is the object's body without its braces, so it pastes into an
// existing one.
function formatSuggestions(suggestions, config) {
  if (!suggestions || !Object.keys(suggestions.entries).length) return null
  return {
    intro: `To accept the blocking ones, add to \`${suggestions.key}\` in ${config}:`,
    json: JSON.stringify(suggestions.entries, null, 2).split('\n').slice(1, -1).join('\n')
  }
}

function buildSummary({title, violations, strict, columns, blocks, suggested}) {
  if (!violations.length) return `## ${title}\n\n:white_check_mark: No violations.\n\n`

  const header = ['Package', ...columns.map((column) => column.header), 'Scope']
  const rows = violations.map((violation) => [
    `\`${violation.name}@${violation.version}\``,
    ...columns.map((column) => column.value(violation)),
    violation.dev ? 'dev' : 'prod'
  ])

  const blocking = violations.filter(blocks).length
  let note = 'This check is advisory and does not fail the build.'
  if (strict && blocking === violations.length) note = 'This check is blocking.'
  else if (strict) {
    note = `${blocking} of ${violations.length} block the check; the rest are advisory.`
  }

  return [
    `## ${title}`,
    '',
    `:warning: ${violations.length} violation(s). ${note}`,
    '',
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(escapeCell).join(' | ')} |`),
    '',
    ...(suggested ? [suggested.intro, '', '```json', suggested.json, '```', ''] : []),
    ''
  ].join('\n')
}
