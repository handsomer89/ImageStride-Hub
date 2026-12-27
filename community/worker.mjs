import index from './allowlist.json' with { type: 'json' }
import { rankPage, row } from './rank.mjs'

const allowed = { preset: new Set(index.preset), workflow: new Set(index.workflow) }
const columns = { download: 'downloaded', like: 'liked', rate: 'rating' }
const maxBody = 512
const maxItems = 24
const maxRows = 10000
const keyPattern = /^[a-z][a-z0-9-]{0,47}\.[1-9][0-9]{0,5}$/
const summary = `
  SELECT t.item, t.downloads, t.likes, t.ratingCount, t.ratingSum,
         coalesce(a.liked, 0) AS liked, coalesce(a.rating, 0) AS myRating
  FROM totals t LEFT JOIN activity a
    ON a.kind = t.kind AND a.item = t.item AND a.actor = ?
  WHERE t.kind = ?`

function reply(data, status = 200, allowedMethods = 'GET, POST') {
  const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
  if (status === 429) headers['Retry-After'] = '60'
  if (status === 401) headers['WWW-Authenticate'] = 'Bearer'
  if (status === 405) headers.Allow = allowedMethods
  return Response.json(data, { status, headers })
}
const fail = (status, methods) => reply({ error: status }, status, methods)

async function actorId(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('')
}

async function readBody(request) {
  const type = request.headers.get('Content-Type') ?? ''
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type) || request.headers.has('Content-Encoding'))
    return fail(415)
  if (Number(request.headers.get('Content-Length')) > maxBody) return fail(413)
  if (!request.body) return fail(400)
  const reader = request.body.getReader()
  try {
    const bytes = new Uint8Array(maxBody)
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (size + value.length > maxBody) {
        void reader.cancel().catch(() => {})
        return fail(413)
      }
      bytes.set(value, size)
      size += value.length
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 4)
      return fail(400)
    const { id, version, action, value } = data
    if (typeof id !== 'string' || !Number.isSafeInteger(version) ||
        typeof action !== 'string' || !Object.hasOwn(columns, action)) return fail(400)
    if (action === 'rate' ? !Number.isInteger(value) || value < 0 || value > 5 :
        action === 'like' ? typeof value !== 'boolean' : value !== true) return fail(400)
    return { item: id + '.' + version, field: columns[action], value: Number(value) }
  } catch {
    return fail(400)
  } finally {
    reader.releaseLock()
  }
}

function page(url, kind) {
  // URLSearchParams encodes commas as %2C. No other parameters, control
  // characters, paths, or encoded item syntax are part of this API.
  if (!url.search.startsWith('?items=') || url.search.length > 7 + maxItems * 58) return fail(400)
  const keys = url.search.slice(7).replace(/%2c/gi, ',').split(',')
  if (
    keys.length > maxItems ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => !keyPattern.test(key))
  )
    return fail(400)
  if (keys.some((key) => !allowed[kind].has(key))) return fail(404)
  return keys
}

async function listing(DB, actor, kind, sparse, keys) {
  const eligible = keys ?? index[kind]
  if (eligible.length > maxRows) return fail(503)
  // Only the legacy v1 format reads the complete allowlist. Bind it as one
  // JSON value to avoid thousands of SQL parameters.
  // Pages use indexed (kind, item) lookups and at most 24 placeholders.
  const selection = keys ? keys.map(() => '?').join(',') : 'SELECT value FROM json_each(?)'
  const params = keys ?? [JSON.stringify(eligible)]
  const sql =
    summary +
    ' AND (t.downloads > 0 OR t.likes > 0 OR t.ratingCount > 0)' +
    ' AND t.item IN (' +
    selection +
    ') LIMIT ?'
  const { results } = await DB.prepare(sql)
    .bind(actor, kind, ...params, eligible.length)
    .all()
  const rows = sparse ? {} : Object.fromEntries(eligible.map((key) => [key, row()]))
  for (const result of results) {
    if (!allowed[kind].has(result.item) || (keys && !keys.includes(result.item))) continue
    rows[result.item] = row(result)
  }
  return reply({ rows })
}

async function handle(request, { DB, INSTALL, BURST }) {
  const url = new URL(request.url)
  const route = /^\/(v1|v2)\/(preset|workflow)$/.exec(url.pathname)
  if (!route || url.hash) return fail(404)
  const [, version, kind] = route
  const sparse = version === 'v2'
  if (!sparse && url.search) return fail(404)
  const method = request.method
  if (sparse && method !== 'GET') return fail(405, 'GET')
  if (method !== 'GET' && method !== 'POST') return fail(405)
  const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('Authorization') ?? '')?.[1]
  if (!token) return fail(401)
  const actor = await actorId(token)
  if (!(await INSTALL.limit({ key: actor })).success || !(await BURST.limit({ key: method })).success)
    return fail(429)

  if (method === 'GET') {
    if (request.body) return fail(400)
    if (sparse && !url.search.startsWith('?items=')) {
      const ranked = await rankPage(DB, actor, kind, url, allowed[kind])
      return ranked.error ? fail(ranked.error) : reply(ranked)
    }
    const keys = sparse ? page(url, kind) : undefined
    if (keys instanceof Response) return keys
    return listing(DB, actor, kind, sparse, keys)
  }

  const input = await readBody(request)
  if (input instanceof Response) return input
  const { item, field, value } = input
  if (!allowed[kind].has(item)) return fail(404)
  // Only fixed column names from the action map enter SQL. No-op updates do
  // not fire triggers. Revoking a missing vote never creates a record.
  const change = value
    ? DB.prepare(`INSERT INTO activity (kind, item, actor, ${field}) VALUES (?, ?, ?, ?)
        ON CONFLICT (kind, item, actor) DO UPDATE SET ${field} = excluded.${field}
        WHERE ${field} <> excluded.${field}`).bind(kind, item, actor, value)
    : DB.prepare(`UPDATE activity SET ${field} = 0
        WHERE kind = ? AND item = ? AND actor = ? AND ${field} <> 0`).bind(kind, item, actor)
  const current = DB.prepare(summary + ' AND t.item = ?').bind(actor, kind, item)
  const [, result] = await DB.batch([change, current])
  return reply({ row: row(result.results[0]) })
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env)
    } catch {
      // Do not echo database errors, requests or credentials into responses or logs.
      return fail(503)
    }
  },
}
