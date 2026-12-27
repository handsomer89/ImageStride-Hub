// From the Hub repository root: node community/seed-rank.mjs
// The output contains the additive schema and public catalog metadata only.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'
import { buildPages } from '../scripts/pages.mjs'
import { pageSize, parseHubPart } from '../scripts/hub-index.mjs'

const script = fileURLToPath(import.meta.url)
const service = dirname(script)
const schema = readFileSync(join(service, 'rank-schema.sql'), 'utf8').replaceAll('\r\n', '\n')
const limit = 48 * 1024
const prefix = 'INSERT INTO rank_stage(kind, position, catalog, item, entry) VALUES\n'
const suffix =
  '\nON CONFLICT(kind, position) DO UPDATE SET catalog=excluded.catalog, item=excluded.item, entry=excluded.entry\n' +
  'WHERE rank_stage.catalog<>excluded.catalog OR rank_stage.item<>excluded.item OR rank_stage.entry<>excluded.entry;\n'
const quote = (str) => "'" + str.replaceAll("'", "''") + "'"

function snapshot(root, kind, verified, allowed) {
  const read = (name, part) => {
    const file = 'pages/' + kind + 's/' + name + '.isidx'
    const bytes = readFileSync(join(root, file))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), verified.get(file), file)
    const text = brotliDecompressSync(bytes, { maxOutputLength: 2 * 1024 * 1024 })
    return parseHubPart(JSON.parse(text.toString('utf8')), kind, part)
  }
  const { first, more, search, total, count } = read('index', 'start')
  assert.equal(allowed.size, count, '请先用 node community/build.mjs 重新生成审核清单。')
  const entries = first.slice(0, total)
  for (let i = 0; entries.length < total; i++) {
    const page = read(more[i], 'page')
    assert.equal(page.length, Math.min(pageSize, count - entries.length))
    entries.push(...page.slice(0, total - entries.length))
  }
  assert.equal(new Set(entries.map((entry) => entry.id)).size, total)
  for (const entry of entries)
    assert(allowed.has(entry.id + '.' + entry.version), '未审核的共享条目 ' + entry.id)
  return { kind, catalog: search, entries }
}

function append(statements, { kind, catalog, entries }) {
  const overhead = Buffer.byteLength(prefix + suffix)
  let batch = [],
    bytes = overhead
  function flush() {
    if (!batch.length) return
    statements.push(prefix + batch.join(',\n') + suffix)
    batch = []
    bytes = overhead
  }
  entries.forEach(({ kind: _kind, ...entry }, position) => {
    const item = entry.id + '.' + entry.version
    // Keep statement delimiters out of JSON, even for command-line SQL
    // splitters. JSON.parse restores apostrophes and semicolons on reads.
    const json = JSON.stringify(entry).replaceAll("'", '\\u0027').replaceAll(';', '\\u003b')
    const tuple = '(' + [quote(kind), position, quote(catalog), quote(item), quote(json)].join(',') + ')'
    const size = Buffer.byteLength(tuple) + 2
    assert(size + overhead <= limit, '单条目录元数据过大。')
    if (batch.length >= 48 || bytes + size > limit) flush()
    batch.push(tuple)
    bytes += size
  })
  flush()
  statements.push(
    'UPDATE rank_catalog SET catalog=' +
      quote(catalog) +
      ', total=' +
      entries.length +
      ' WHERE kind=' +
      quote(kind) +
      ';\n',
  )
}

export function buildRankSeed(root = dirname(service)) {
  const verified = buildPages(root, { check: true })
  const list = JSON.parse(readFileSync(join(root, 'community', 'allowlist.json'), 'utf8'))
  const statements = [schema]
  const catalogs = []
  for (const kind of ['preset', 'workflow']) {
    const directory = snapshot(root, kind, verified, new Set(list[kind]))
    append(statements, directory)
    catalogs.push(directory)
  }
  return { sql: statements.join('\n'), catalogs }
}

if (process.argv[1] && !relative(process.argv[1], script)) {
  const { sql, catalogs } = buildRankSeed()
  const dir = join(service, '.wrangler')
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir)
  assert(lstatSync(dir).isDirectory(), dir)
  const output = join(dir, 'seed.sql')
  const existing = lstatSync(output, { throwIfNoEntry: false })
  if (existing) assert(existing.isFile() && existing.nlink === 1, output)
  const temp = join(dir, 'seed-' + randomUUID() + '.tmp')
  writeFileSync(temp, sql, { flag: 'wx', mode: 0o600 })
  renameSync(temp, output)
  for (const { kind, catalog, entries } of catalogs) console.log(kind, entries.length, catalog)
  console.log('已生成排名索引增量 SQL', output, Buffer.byteLength(sql), '字节')
}
