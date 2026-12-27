import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { buildPages } from '../scripts/pages.mjs'
import { rankPage } from './rank.mjs'
import { buildRankSeed } from './seed-rank.mjs'

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
const sha = (text) => createHash('sha256').update(text).digest('hex')
const entry = (id, version = 1) => ({
  id,
  version,
  title: "O'Brien; 云影",
  author: 'tester',
  description: '保留肤色',
  tags: ['窗光'],
  category: '人像',
  sha256: sha(id + version),
})
const key = ({ id, version }) => id + '.' + version

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'imagestride-rank-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(schema)
  for (const folder of ['presets', 'workflows', 'community']) mkdirSync(join(root, folder))
  function publish(preset) {
    for (const [kind, entries] of Object.entries({ preset, workflow: [] })) {
      const index = { format: 'ImageStrideHub', version: 1, kind, entries }
      writeFileSync(join(root, kind + 's', 'index.json'), JSON.stringify(index))
    }
    const allowed = { preset: preset.map(key).sort(), workflow: [] }
    writeFileSync(join(root, 'community', 'allowlist.json'), JSON.stringify(allowed))
    buildPages(root)
    return buildRankSeed(root)
  }
  return { db, root, publish }
}

test('staging a new snapshot keeps the current one live and includes votes up to activation', (t) => {
  const { db, publish } = fixture(t)
  const original = [entry('lead'), entry('other')]
  const before = publish(original)
  db.exec(before.sql)
  const vote = db.prepare("INSERT INTO activity (kind, item, actor, liked) VALUES ('preset', ?, ?, 1)")
  vote.run('lead.1', sha('one'))
  const versions = [...original, ...Array.from({ length: 23 }, (_, i) => entry('row-' + i)), entry('lead', 2)]
  const { sql, catalogs } = publish(versions)
  const active = db.prepare(`
    SELECT r.item, r.likes, r.entry FROM rank_items r
    JOIN rank_catalog c USING (kind, catalog)
    WHERE r.kind='preset' ORDER BY r.position`)
  assert.notEqual(before.catalogs[0].catalog, catalogs[0].catalog)
  assert.doesNotMatch(sql, /\b(?:DELETE|REPLACE|DROP)\b/i)
  assert.ok(!sql.includes(sha('one')))
  const activate = sql.indexOf('UPDATE rank_catalog SET catalog=')
  assert.ok(activate > 0)
  assert.throws(() => db.exec(sql.slice(activate)), /Incomplete ranking seed/)
  db.exec(sql.slice(0, activate))
  assert.deepEqual(
    active.all().map((r) => r.item),
    original.map(key),
  )
  vote.run('other.1', sha('two'))
  assert.deepEqual(
    active.all().map((r) => r.likes),
    [1, 1],
  )
  db.exec(sql.slice(activate))
  const next = active.all()
  assert.equal(next.length, 25)
  assert.deepEqual(
    next.map((r) => r.item),
    ['lead.2', ...versions.slice(1, -1).map(key)],
  )
  assert.deepEqual(
    next.slice(0, 2).map((r) => r.likes),
    [0, 1],
  )
  assert.equal(JSON.parse(next[0].entry).title, original[0].title)
  assert.equal(db.prepare("SELECT likes FROM totals WHERE item='lead.1'").get().likes, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM activity').get().n, 2)
  db.exec(sql)
  assert.deepEqual(active.all(), next)
})

test('seed generation refuses stale or unreviewed catalog data', (t) => {
  const { root, publish } = fixture(t)
  publish([entry('lead')])
  const list = join(root, 'community', 'allowlist.json')
  writeFileSync(list, JSON.stringify({ preset: ['unreviewed.1'], workflow: [] }))
  assert.throws(() => buildRankSeed(root), /未审核/)
  writeFileSync(list, JSON.stringify({ preset: [], workflow: [] }))
  assert.throws(() => buildRankSeed(root), /审核清单/)
  writeFileSync(join(root, 'pages', 'presets', 'index.isidx'), 'bad index')
  assert.throws(() => buildRankSeed(root))
})

test('10,000 items use bounded SQL statements, index-only filtering and a seek into the last tie', async (t) => {
  const { db, publish } = fixture(t)
  const items = Array.from({ length: 10000 }, (_, i) => entry('row-' + i))
  const { sql, catalogs } = publish(items)
  const batches = sql.match(/INSERT INTO rank_stage[^;]*;/g)
  assert.ok(batches.length >= Math.ceil(items.length / 48))
  for (const batch of batches) {
    assert.ok(Buffer.byteLength(batch) <= 48 * 1024)
    assert.ok(batch.split("('preset'").length - 1 <= 48)
  }
  db.exec(sql)
  const statements = []
  const DB = {
    prepare(sql) {
      return { bind: (...values) => ({ sql, values }) }
    },
    batch(queries) {
      statements.push(...queries)
      return queries.map(({ sql, values }) => ({ results: db.prepare(sql).all(...values) }))
    },
  }
  const allowed = new Set(items.map(key))
  function rank(extra) {
    statements.length = 0
    const url = new URL('https://local.invalid/v2/preset?order=rating&catalog=' + catalogs[0].catalog + extra)
    return rankPage(DB, sha('test'), 'preset', url, allowed)
  }
  const filter = '0'.repeat(2499) + '8'
  const sparse = await rank('&include=' + filter + '&brief=1')
  assert.deepEqual(sparse.entries.map(key), ['row-9999.1'])
  assert.deepEqual(sparse.rows, {})
  const query = statements.at(-1)
  const ops = db.prepare('EXPLAIN ' + query.sql).all(...query.values)
  const deferred = ops.find((op) => op.opcode === 'DeferredSeek')
  assert.ok(deferred)
  const bitTest = ops.find((op) => op.opcode === 'BitAnd')
  const firstEntryRead = ops.find((op) => op.opcode === 'Column' && op.p1 === deferred.p3)
  assert.ok(deferred.addr < bitTest.addr && bitTest.addr < firstEntryRead.addr)
  const last = await rank('&after=-1_9975&include=' + 'f'.repeat(2500))
  assert.deepEqual(last.entries.map(key), items.slice(-24).map(key))
  assert.ok(!('next' in last))
  const empty = await rankPage(
    DB,
    sha('test'),
    'workflow',
    new URL('https://local.invalid/v2/workflow?order=downloads&catalog=' + catalogs[1].catalog),
    new Set(),
  )
  assert.deepEqual(empty, { entries: [], rows: {} })
})
