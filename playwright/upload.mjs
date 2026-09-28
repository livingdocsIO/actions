import {createHash} from 'node:crypto'
import {open, stat} from 'node:fs/promises'

const service = 'twirp/github.actions.results.api.v1.ArtifactService'
const blockSize = 8 * 1024 * 1024

const backoff = (attempt) => new Promise((resolve) => setTimeout(resolve, 1000 * 1.5 ** attempt))

async function retry (label, fn, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    let res
    try {
      res = await fn()
    } catch (err) {
      if (attempt >= attempts) throw err
      await backoff(attempt)
      continue
    }
    if (res.ok) return res
    const body = await res.text()
    const error = new Error(`${label}: ${res.status} ${body.slice(0, 300)}`)
    error.conflict = res.status === 409 || /already exists/i.test(body)
    if (error.conflict || (res.status !== 429 && res.status < 500) || attempt >= attempts) throw error
    await backoff(attempt)
  }
}

export function backendIds (token) {
  const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())
  for (const scope of String(payload.scp ?? '').split(' ')) {
    const [kind, run, job] = scope.split(':')
    if (kind === 'Actions.Results' && run && job) return {workflow_run_backend_id: run, workflow_job_run_backend_id: job}
  }
  throw new Error('ACTIONS_RUNTIME_TOKEN has no Actions.Results scope')
}

// The artifact v4 protocol of @actions/artifact: create, put the file as a
// block blob to the signed URL, finalize with its digest. A zip uploaded as
// application/zip is an ordinary, archived artifact.
export async function uploadArtifact ({file, name, retentionDays, contentType = 'application/zip', env = process.env}) {
  const token = env.ACTIONS_RUNTIME_TOKEN
  const base = env.ACTIONS_RESULTS_URL
  if (!token || !base) throw new Error('ACTIONS_RUNTIME_TOKEN and ACTIONS_RESULTS_URL are only set for a JavaScript action')
  const ids = backendIds(token)
  const {size} = await stat(file)

  const twirp = async (method, body) => {
    const res = await retry(method, () => fetch(new URL(`${service}/${method}`, base), {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
      body: JSON.stringify(body)
    }))
    const json = await res.json()
    if (!json.ok) throw new Error(`${method}: the artifact service answered not ok`)
    return json
  }

  const create = {...ids, name, version: 7, mime_type: contentType}
  if (retentionDays) create.expires_at = new Date(Date.now() + retentionDays * 86400000).toISOString()
  const {signed_upload_url: url} = await twirp('CreateArtifact', create)

  const hash = createHash('sha256')
  const blocks = []
  const fh = await open(file, 'r')
  try {
    for (let offset = 0; offset < size; offset += blockSize) {
      const chunk = Buffer.alloc(Math.min(blockSize, size - offset))
      const {bytesRead} = await fh.read(chunk, 0, chunk.length, offset)
      if (bytesRead !== chunk.length) throw new Error(`${file} shrank while it was uploaded`)
      hash.update(chunk)
      const id = Buffer.from(String(blocks.length).padStart(6, '0')).toString('base64')
      blocks.push(id)
      await retry('PutBlock', () => fetch(`${url}&comp=block&blockid=${encodeURIComponent(id)}`, {method: 'PUT', body: chunk}))
    }
  } finally {
    await fh.close()
  }
  const list = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blocks.map((b) => `<Latest>${b}</Latest>`).join('')}</BlockList>`
  await retry('PutBlockList', () => fetch(`${url}&comp=blocklist`, {
    method: 'PUT',
    headers: {'Content-Type': 'application/xml', 'x-ms-blob-content-type': contentType},
    body: list
  }))

  const digest = hash.digest('hex')
  const {artifact_id: id} = await twirp('FinalizeArtifact', {...ids, name, size: String(size), hash: `sha256:${digest}`})
  return {id: String(id), size, digest}
}
