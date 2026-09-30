import path from 'node:path'

export function input(name, env = process.env) {
  return (env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
}

export function lines(value) {
  return value
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
}

export function split(value) {
  const args = []
  let current = null
  let quote = null
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < value.length) current += value[++i]
      else current += c
    } else if (c === '"' || c === "'") {
      quote = c
      current ??= ''
    } else if (c === '\\' && i + 1 < value.length) {
      current = (current ?? '') + value[++i]
    } else if (/\s/.test(c)) {
      if (current !== null) args.push(current)
      current = null
    } else {
      current = (current ?? '') + c
    }
  }
  if (quote) throw new Error(`Unterminated ${quote} in: ${value}`)
  if (current !== null) args.push(current)
  return args
}

export function imageName(image) {
  return image.split('@')[0].split('/').pop().split(':')[0]
}

export function pickJobNetwork(networks) {
  const found = networks.filter((n) => n.startsWith('github_network_'))
  if (found.length > 1) {
    throw new Error(
      `Found ${found.length} job networks (${found.join(', ')}), pass the network input`
    )
  }
  return found[0] ?? ''
}

// Shaped like job.services, so wait-for-datastores takes it next to toJSON(job.services).
export function serviceEntry(key, id, network, inspectedPorts) {
  const ports = {}
  for (const [port, bindings] of Object.entries(inspectedPorts ?? {})) {
    if (bindings?.length) ports[port.split('/')[0]] = bindings[0].HostPort
  }
  return {[key]: {id, network, ports}}
}

export function buildRun(inputs, workspace) {
  if (!inputs.image) throw new Error('The image input is required')
  const detach = inputs.detach !== 'false'
  const args = ['run', '--quiet', detach ? '--detach' : '--rm']
  const env = {}

  if (inputs.network) args.push('--network', inputs.network)
  // A one-off sharing a service's image would otherwise share its alias, and DNS would answer with both.
  const name = inputs.name || (detach ? imageName(inputs.image) : '')
  if (inputs.network && name) args.push('--network-alias', name)
  for (const port of lines(inputs.ports ?? '')) args.push('--publish', port)

  for (const volume of lines(inputs.volumes ?? '')) {
    const [host, ...rest] = volume.split(':')
    const source = host.startsWith('.') ? path.resolve(workspace, host) : host
    args.push('--volume', [source, ...rest].join(':'))
  }

  for (const line of lines(inputs.env ?? '')) {
    const eq = line.indexOf('=')
    if (eq < 1) throw new Error(`Expected KEY=VALUE in env, got: ${line}`)
    const key = line.slice(0, eq)
    env[key] = line.slice(eq + 1)
    args.push('--env', key)
  }

  args.push(...split(inputs.options ?? ''), inputs.image, ...split(inputs.command ?? ''))
  return {args, env, detach, name}
}
