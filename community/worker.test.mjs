import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import worker from './worker.mjs'
import { buildRankSeed } from './seed-rank.mjs'
import index from './allowlist.json' with { type: 'json' }

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
const seed = buildRankSeed()
const directories = Object.fromEntries(seed.catalogs.map((entry) => [entry.kind, entry]))
const alice = randomBytes(32).toString('hex')
const bob = randomBytes(32).toString('hex')
const digest = (token) => createHash('sha256').update(token).digest('hex')
const zero = { downloads: 0, likes: 0, ratingCount: 0, ratingSum: 0, liked: false, myRating: 0 }
const item = { id: 'studio', version: 1 }
const action = (action, value) => ({ ...item, action, value })

// A narrow D1 adapter. Requests are passed directly to the local handler.
function setup(t) {
  const db = new DatabaseSync(':memory:')
  const queries = []
  t.after(() => db.close())
  db.exec(schema)
  db.exec(schema)
  const env = {
    INSTALL: { limit: () => ({ success: true }) },
    BURST: { limit: () => ({ success: true }) },
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql)
        return {
          bind: (...values) => ({
            all: () => {
              queries.push({ sql, values })
              return { results: stmt.all(...values) }
            },
          }),
        }
      },
      batch(statements) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const results = statements.map((statement) => statement.all())
          db.exec('COMMIT')
          return results
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
    },
  }
  async function request({ token = alice, path = 'workflow', data, headers, body, method, api = 'v1' } = {}) {
    const raw = body ?? JSON.stringify(data)
    return worker.fetch(
      new Request('https://local.invalid/' + api + '/' + path, {
        method: method ?? (raw === undefined ? 'GET' : 'POST'),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
        body: raw,
        duplex: 'half',
      }),
      env,
    )
  }
  async function success(data, token, path) {
    const response = await request({ data, token, path })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('Cache-Control'), /no-store/)
    const json = await response.json()
    assert.deepEqual(Object.keys(json), [data ? 'row' : 'rows'])
    return json.row ?? json.rows
  }
  return { db, env, request, success, queries }
}

test('v2 group reads only requested item versions, with aggregate counts and this installation’s flags', async (t) => {
  const { db, request, success, queries } = setup(t)
  await success(action('like', true))
  await success(action('rate', 4))
  await success(action('rate', 2), bob)
  await success({ ...action('download', true), id: 'flowers' }, bob)
  await success({ ...action('like', true), id: 'sky' })
  await success({ ...action('like', false), id: 'sky' })
  await success({ ...action('like', true), id: 'cream' }, alice, 'preset')
  db.prepare('INSERT INTO activity(kind,item,actor,liked) VALUES (?,?,?,1)').run(
    'workflow',
    'withdrawn.9',
    digest(alice),
  )
  queries.length = 0
  const page = await request({ api: 'v2', path: 'workflow?items=studio.1,sky.1' })
  assert.equal(page.status, 200)
  assert.match(page.headers.get('Cache-Control'), /private, no-store/)
  assert.equal(page.headers.get('Vary'), 'Authorization')
  const rows = await page.json()
  const studio = { ...zero, likes: 1, liked: true, ratingCount: 2, ratingSum: 6, myRating: 4 }
  assert.deepEqual(rows, { rows: { 'studio.1': studio } })
  assert.equal(queries.length, 1)
  const [{ sql, values }] = queries
  assert.deepEqual(values, [digest(alice), 'workflow', 'studio.1', 'sky.1', 2])
  assert.doesNotMatch(sql, /studio\.1|sky\.1|SELECT \*/i)
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...values)
  assert.ok(plan.some(({ detail }) => /SEARCH t .*kind=\? AND item=\?/.test(detail)))
  assert.ok(plan.some(({ detail }) => /SEARCH a .*actor=\?/.test(detail)))
  const other = await request({ api: 'v2', path: 'workflow?items=studio.1%2Csky.1', token: bob })
  assert.deepEqual(await other.json(), { rows: { 'studio.1': { ...studio, liked: false, myRating: 2 } } })
  const sparse = await request({ api: 'v2', path: 'workflow?items=studio.1,flowers.1' })
  assert.deepEqual(await sparse.json(), {
    rows: { 'studio.1': studio, 'flowers.1': { ...zero, downloads: 1 } },
  })
  const legacy = await success()
  assert.deepEqual(legacy['studio.1'], studio)
  assert.deepEqual(legacy['sky.1'], zero)
  assert.ok(!('withdrawn.9' in legacy))
  const empty = await request({ api: 'v2', path: 'workflow?items=sky.1' })
  assert.deepEqual(await empty.json(), { rows: {} })
})

test('v2 accepts at most 24 allowlisted keys and never turns malformed pages into full reads', async (t) => {
  const { request, queries } = setup(t)
  const keys = index.preset.slice(0, 24)
  assert.equal(keys.length, 24)
  const page = await request({ api: 'v2', path: 'preset?items=' + keys.join(',') })
  assert.equal(page.status, 200)
  assert.deepEqual(await page.json(), { rows: {} })
  assert.deepEqual(queries[0].values, [digest(alice), 'preset', ...keys, 24])
  queries.length = 0
  for (const [status, options] of [
    [405, { data: action('like', true) }],
    [405, { method: 'DELETE' }],
    [401, { token: 'invalid' }],
    [400, { path: 'workflow' }],
    [400, { path: 'preset' }],
    [404, { path: 'model' }],
    [400, { path: 'workflow?items=' }],
    [400, { path: 'workflow?items=studio.1,' }],
    [400, { path: 'workflow?items=studio.1,studio.1' }],
    [400, { path: 'workflow?items=studio.0' }],
    [400, { path: 'workflow?items=studio.01' }],
    [400, { path: 'workflow?items=studio.1&items=sky.1' }],
    [400, { path: 'workflow?items=studio.1&token=other' }],
    [400, { path: 'workflow?items=studio.1%27%29' }],
    [400, { path: 'workflow?items=../studio.1' }],
    [400, { path: 'workflow?actor=all' }],
    [400, { path: 'preset?items=' + index.preset.slice(0, 25).join(',') }],
    [400, { path: 'preset?items=' + 'a'.repeat(1500) }],
    [404, { path: 'workflow?items=studio.1,unknown.1' }],
    [404, { path: 'workflow?items=studio.2' }],
    [404, { path: 'workflow?items=cream.1' }],
    [404, { api: 'v1', path: 'workflow?items=studio.1' }],
  ]) {
    const response = await request({ api: 'v2', ...options })
    assert.equal(response.status, status, JSON.stringify(options))
    if (status === 405) assert.equal(response.headers.get('Allow'), 'GET')
    assert.deepEqual(await response.json(), { error: status })
  }
  assert.equal(queries.length, 0)
})

const entryKey = ({ id, version }) => id + '.' + version
function includeBits(total, positions) {
  const bits = new Uint8Array(Math.ceil(total / 4))
  for (const i of positions) bits[i >> 2] |= 1 << (i & 3)
  return Array.from(bits, (n) => n.toString(16)).join('')
}
function ranked(kind, order, extras = '') {
  return kind + '?order=' + order + '&catalog=' + directories[kind].catalog + extras
}
async function page(request, kind, order, { after, include, token } = {}) {
  const extra = (after ? '&after=' + after : '') + (include ? '&include=' + include : '')
  const res = await request({ api: 'v2', path: ranked(kind, order, extra), token })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Vary'), 'Authorization')
  assert.match(res.headers.get('Cache-Control'), /private, no-store/)
  const data = await res.json()
  assert.deepEqual(Object.keys(data).sort(), data.next ? ['entries', 'next', 'rows'] : ['entries', 'rows'])
  assert.ok(data.entries.length <= 24)
  assert.deepEqual(Object.keys(data.rows), data.entries.map(entryKey))
  if (data.next) assert.match(data.next, /^(?:-1|0|[1-9][0-9]{0,9})(?:\.[0-9]{1,18})?_[0-9]{1,4}$/)
  return data
}

test('rank seed backfills existing votes, preserves all activity and keeps v1 updates live', async (t) => {
  const { db, request, success } = setup(t)
  await success(action('like', true))
  await success(action('rate', 5))
  await success(action('rate', 3), bob)
  db.prepare('INSERT INTO activity(kind,item,actor,liked) VALUES (?,?,?,1)').run(
    'workflow',
    'withdrawn.9',
    digest(alice),
  )
  const before = db.prepare('SELECT * FROM activity ORDER BY kind,item,actor').all()
  const totals = db.prepare('SELECT * FROM totals ORDER BY kind,item').all()
  db.exec(seed.sql)
  db.exec(seed.sql)
  assert.deepEqual(db.prepare('SELECT * FROM activity ORDER BY kind,item,actor').all(), before)
  assert.deepEqual(db.prepare('SELECT * FROM totals ORDER BY kind,item').all(), totals)
  for (const { kind, catalog, entries } of seed.catalogs) {
    const stored = db
      .prepare('SELECT item,position,entry FROM rank_items WHERE kind=? AND catalog=? ORDER BY position')
      .all(kind, catalog)
    assert.equal(stored.length, entries.length)
    assert.deepEqual(
      stored.map((e) => e.position),
      entries.map((_, i) => i),
    )
    assert.deepEqual(
      stored.map((e) => e.item),
      entries.map(entryKey),
    )
    assert.deepEqual(
      stored.map((e) => ({ kind, ...JSON.parse(e.entry) })),
      JSON.parse(JSON.stringify(entries)),
    )
  }
  const top = await page(request, 'workflow', 'rating')
  assert.equal(top.entries[0].id, 'studio')
  assert.deepEqual(top.rows['studio.1'], {
    ...zero,
    likes: 1,
    liked: true,
    ratingCount: 2,
    ratingSum: 8,
    myRating: 5,
  })
  assert.ok(!('withdrawn.9' in top.rows))
  assert.ok(!JSON.stringify(top).includes(digest(alice)))
  assert.ok(!JSON.stringify(top).includes(bob))
  const peer = await page(request, 'workflow', 'rating', { token: bob })
  assert.deepEqual(peer.rows['studio.1'], { ...top.rows['studio.1'], liked: false, myRating: 3 })
  await success(action('rate', 0))
  await success(action('rate', 0), bob)
  await success(action('like', false))
  assert.deepEqual((await page(request, 'workflow', 'rating')).rows['studio.1'], zero)
  const sky = { ...action('download', true), id: 'sky' }
  await success(sky)
  assert.equal((await page(request, 'workflow', 'downloads')).entries[0].id, 'sky')
  await success({ ...sky, action: 'like' }, bob)
  const liked = await page(request, 'workflow', 'likes')
  assert.equal(liked.entries[0].id, 'sky')
  assert.deepEqual(liked.rows['sky.1'], { ...zero, likes: 1, downloads: 1 })
  assert.deepEqual(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

test('ranked pages seek each composite index through ties, unranked rows and sparse filters', async (t) => {
  const { db, request, queries } = setup(t)
  db.exec(seed.sql)
  const { entries } = directories.preset
  assert.ok(entries.length > 48)
  const put = db.prepare('INSERT INTO activity(kind,item,actor,downloaded,liked,rating) VALUES (?,?,?,?,?,?)')
  const actors = [alice, bob, 'c', 'd'].map(digest)
  const records = entries.map((entry, position) => {
    const downloads = position % 5,
      likes = position % 3
    const ratings = position < 30 ? [5, 4, 4] : position < 35 ? [3, 4, 3] : []
    for (let i = 0; i < Math.max(downloads, likes, ratings.length); i++)
      put.run('preset', entryKey(entry), actors[i], Number(i < downloads), Number(i < likes), ratings[i] ?? 0)
    return {
      entry,
      position,
      downloads,
      likes,
      rating: ratings.length ? ratings.reduce((a, b) => a + b) / ratings.length : -1,
    }
  })
  for (const order of ['downloads', 'likes', 'rating']) {
    for (const filtered of [false, true]) {
      const chosen = records.filter(({ position }) => !filtered || position % 3 !== 1)
      const include = filtered
        ? includeBits(
            entries.length,
            chosen.map((r) => r.position),
          )
        : undefined
      const expected = chosen.sort((a, b) => b[order] - a[order] || a.position - b.position)
      let after
      for (let start = 0; start < expected.length; start += 24) {
        queries.length = 0
        const result = await page(request, 'preset', order, { after, include })
        const wanted = expected.slice(start, start + 24)
        assert.deepEqual(result.entries, JSON.parse(JSON.stringify(wanted.map((r) => r.entry))))
        const last = wanted.at(-1)
        assert.equal(
          result.next,
          start + 24 < expected.length ? last[order] + '_' + last.position : undefined,
        )
        assert.equal(queries.length, 2)
        const { sql, values } = queries[1]
        assert.match(sql, /LIMIT 25$/)
        assert.doesNotMatch(sql, /OFFSET|FROM totals|SELECT \*/i)
        if (include) assert.ok(!sql.includes(include))
        const plan = db
          .prepare('EXPLAIN QUERY PLAN ' + sql)
          .all(...values)
          .map((r) => r.detail)
        const seek = plan.find((detail) => detail.includes('USING INDEX rank_' + order))
        assert.ok(seek, plan.join('\n'))
        if (after) assert.match(seek, /position\)>\(\?,\?\)/)
        assert.ok(plan.some((detail) => /SEARCH a USING PRIMARY KEY .*actor=\?/.test(detail)))
        assert.ok(
          plan.every((detail) => !/SCAN |TEMP B-TREE/i.test(detail)),
          plan.join('\n'),
        )
        after = result.next
      }
    }
  }
  for (const size of [0, 1, 24, 25]) {
    const selected = records.slice(records.length - size).map((r) => r.position)
    const include = includeBits(records.length, selected)
    queries.length = 0
    const result = await page(request, 'preset', 'likes', { include })
    assert.equal(result.entries.length, Math.min(size, 24))
    assert.equal(!!result.next, size > 24)
    if (!size) assert.equal(queries.length, 1)
  }
})

test('brief rank pages refer only to original first-page entries and omit inactive statistics', async (t) => {
  const { db, request, success } = setup(t)
  db.exec(seed.sql)
  const { entries } = directories.preset
  const later = entries[29]
  await success({ id: later.id, version: later.version, action: 'like', value: true }, alice, 'preset')
  const full = await page(request, 'preset', 'likes')
  const response = await request({ api: 'v2', path: ranked('preset', 'likes', '&brief=1') })
  assert.equal(response.status, 200)
  const brief = await response.json()
  assert.deepEqual(brief.entries[0], full.entries[0])
  assert.deepEqual(brief.entries.slice(1), entries.slice(0, 23).map(entryKey))
  assert.deepEqual(brief.rows, { [entryKey(later)]: { ...zero, likes: 1, liked: true } })
  assert.equal(brief.next, full.next)
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length)
  const next = await request({
    api: 'v2',
    path: ranked('preset', 'likes', '&after=' + brief.next + '&brief=1'),
  })
  const second = await next.json()
  assert.equal(second.entries[0], entryKey(entries[23]))
  assert.deepEqual(second.entries[1], JSON.parse(JSON.stringify(entries[24])))
  assert.deepEqual(second.rows, {})
  const workflow = await request({ api: 'v2', path: ranked('workflow', 'rating', '&brief=1') })
  assert.deepEqual(await workflow.json(), {
    entries: directories.workflow.entries.slice(0, 24).map(entryKey),
    rows: {},
    ...(directories.workflow.entries.length > 24 ? { next: '-1_23' } : {}),
  })
})

test('rank requests require the current catalog, valid order, cursor and exact lower-case bitmap', async (t) => {
  const { db, request } = setup(t)
  db.exec(seed.sql)
  const base = ranked('workflow', 'downloads')
  const catalog = directories.workflow.catalog
  const total = directories.workflow.entries.length
  const mask = includeBits(total, [0, total - 1])
  const filtered = await page(request, 'workflow', 'downloads', { include: mask })
  assert.deepEqual(
    filtered.entries.map(entryKey),
    [directories.workflow.entries[0], directories.workflow.entries.at(-1)].map(entryKey),
  )
  assert.deepEqual(
    await page(request, 'workflow', 'downloads', { include: mask, after: '9999999999_0' }),
    filtered,
  )
  for (const [status, path] of [
    [400, 'workflow?order=downloads'],
    [400, 'workflow?catalog=' + catalog],
    [400, 'workflow?order=downloads&catalog=abc'],
    [400, ranked('workflow', 'constructor')],
    [400, ranked('workflow', 'likes%20desc')],
    [409, 'workflow?order=likes&catalog=' + directories.preset.catalog],
    [409, 'workflow?order=likes&catalog=' + '0'.repeat(64)],
    [400, base + '&order=rating'],
    [400, base + '&catalog=' + catalog],
    [400, base + '&items=sky.1'],
    [400, base + '&brief=0'],
    [400, base + '&brief=true'],
    [400, base + '&brief=1&brief=1'],
    [400, base + '&include=0'],
    [400, base + '&include=' + mask + '0'],
    [400, base + '&include=' + mask.replace(/^./, 'F')],
    ...(total % 4 ? [[400, base + '&include=' + mask.slice(0, -1) + 'f']] : []),
    [400, base + '&include=' + mask + '&after=0_2'],
    [400, base + '&after=0_' + total],
    [400, base + '&after=-1_0'],
    [400, base + '&after=4.2_0'],
    [400, base + '&after=1_0&after=2_0'],
    [400, base + '&after=1e2_0'],
    [400, base + '&after=1_12345'],
    [400, base + '&after=10000000000_0'],
    [400, ranked('workflow', 'rating', '&after=5.1_0')],
    [400, ranked('workflow', 'rating', '&after=0_0')],
    [400, ranked('workflow', 'rating', '&after=-1.5_0')],
    [400, ranked('workflow', 'rating', '&after=4.' + '5'.repeat(19) + '_0')],
    [400, base + '&url=https://example.org'],
    [400, base + '&include=' + '1'.repeat(3000)],
  ]) {
    const response = await request({ api: 'v2', path })
    assert.equal(response.status, status, path)
    assert.deepEqual(await response.json(), { error: status })
  }
})

test('only reviewed versions are listed, with zeros and no private history', async (t) => {
  const { db, success } = setup(t)
  db.prepare('INSERT INTO activity(kind,item,actor,liked) VALUES (?,?,?,1)')
    .run('workflow', 'withdrawn.9', digest(alice))
  for (const kind of ['preset', 'workflow']) {
    const rows = await success(undefined, alice, kind)
    assert.deepEqual(Object.keys(rows).sort(), index[kind])
    for (const value of Object.values(rows)) assert.deepEqual(value, zero)
  }
  const preset = { id: 'cream', version: 1, action: 'like', value: true }
  assert.deepEqual(await success(preset, alice, 'preset'), { ...zero, liked: true, likes: 1 })
  assert.deepEqual((await success())['studio.1'], zero)
})

test('parallel retries deduplicate and do not replace unrelated fields', async (t) => {
  const { db, success } = setup(t)
  const commands = [action('download', true), action('like', true), action('rate', 5)]
  await Promise.all(Array.from({ length: 36 }, (_, i) => success(commands[i % 3])))
  const expected = { downloads: 1, likes: 1, ratingCount: 1, ratingSum: 5, liked: true, myRating: 5 }
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n
  const before = changes()
  for (const cmd of commands) assert.deepEqual(await success(cmd), expected)
  assert.equal(changes(), before)
  assert.equal(db.prepare('SELECT count(*) AS n FROM activity').get().n, 1)
  assert.ok(db.prepare('SELECT actor FROM activity').get().actor === digest(alice))
  assert.deepEqual((await success(undefined, bob))['studio.1'], { ...expected, liked: false, myRating: 0 })
})

test('likes, ratings and revocations stay consistent with independent installations', async (t) => {
  const { db, success } = setup(t)
  assert.deepEqual(await success(action('like', false)), zero)
  assert.deepEqual(await success(action('rate', 0)), zero)
  assert.equal(db.prepare('SELECT count(*) AS n FROM activity').get().n, 0)
  await success(action('download', true))
  await success(action('rate', 1))
  await success(action('like', true), bob)
  await success(action('rate', 5), bob)
  assert.deepEqual(await success(action('rate', 3)), {
    ...zero, downloads: 1, likes: 1, ratingCount: 2, ratingSum: 8, myRating: 3,
  })
  await success(action('like', false), bob)
  await success(action('rate', 0), bob)
  assert.equal(db.prepare('SELECT count(*) AS n FROM activity').get().n, 1)
  assert.deepEqual(await success(action('rate', 0)), { ...zero, downloads: 1 })
  assert.deepEqual(await success(action('download', true), bob), { ...zero, downloads: 2 })
})

test('reject unexpected routes, fields, tokens, malformed bodies and chunked overflow', async (t) => {
  const { db, request } = setup(t)
  const good = action('like', true)
  for (const [status, options] of [
    [404, { path: 'model' }],
    [404, { path: 'workflow?url=example' }],
    [405, { method: 'PUT' }],
    [401, { token: 'A'.repeat(64) }],
    [401, { headers: { Authorization: '' } }],
    [401, { token: 'f'.repeat(63) }],
    [404, { data: { ...good, id: 'unknown' } }],
    [404, { data: { ...good, version: 999999 } }],
    [404, { data: good, path: 'preset' }],
    [400, { data: { ...good, version: '1' } }],
    [400, { data: { ...good, url: 'https://example.invalid' } }],
    [400, { data: action('constructor', true) }],
    [400, { data: action('download', false) }],
    [400, { data: action('rate', 5.1) }],
    [400, { data: action('rate', -1) }],
    [400, { data: action('like', 1) }],
    [400, { body: '{' }],
    [400, { body: new Uint8Array([255]) }],
    [415, { data: good, headers: { 'Content-Type': 'text/plain' } }],
    [413, { data: good, headers: { 'Content-Length': '999' } }],
    [413, { body: new ReadableStream({ start(c) {
      c.enqueue(new Uint8Array(512))
      c.enqueue(new Uint8Array(1))
      c.close()
    } }) }],
  ]) {
    const response = await request(options)
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), { error: status })
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM activity').get().n, 0)
})

test('rate limits use digests and method buckets, database failures do not leak inputs', async (t) => {
  const { db, env, request } = setup(t)
  const body = { data: action('rate', 4) }
  let install, burst
  env.INSTALL.limit = ({ key }) => { install = key; return { success: false } }
  assert.equal((await request(body)).status, 429)
  assert.ok(install === digest(alice))
  env.INSTALL.limit = () => ({ success: true })
  env.BURST.limit = ({ key }) => { burst = key; return { success: false } }
  assert.equal((await request(body)).status, 429)
  assert.equal(burst, 'POST')
  env.BURST.limit = () => ({ success: true })
  const prepare = env.DB.prepare
  env.DB.prepare = (sql) => /FROM totals/.test(sql)
    ? { bind: () => ({ all: () => { throw Error(alice) } }) }
    : prepare(sql)
  const failed = await request(body)
  assert.equal(failed.status, 503)
  assert.deepEqual(await failed.json(), { error: 503 })
  for (const table of ['activity', 'totals'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
})
