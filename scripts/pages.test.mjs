import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { parseHubPart } from './hub-index.mjs'
import { buildPages } from './pages.mjs'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const row = (id, version = 1, category = '人像') => ({
  id, version, category, title: '自然光', author: 'tester', description: '保留肤色', tags: ['窗光'], sha256: sha(id),
})
const index = (kind, entries) => JSON.stringify({ format: 'ImageStrideHub', version: 1, kind, entries })
const decode = (file) => JSON.parse(brotliDecompressSync(readFileSync(file)))

function fixture(t, presets = [], workflows = []) {
  const root = mkdtempSync(join(tmpdir(), 'imagestride-pages-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (name, bytes) => {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }
  put('presets/index.json', index('preset', presets))
  put('workflows/index.json', index('workflow', workflows))
  put('models/index.json', index('model', []))
  return { root, put, page: (id, kind = 'preset') => join(root, 'pages', kind + 's', id + '.isidx') }
}

test('latest versions retain first-seen id order, then all history in source order', (t) => {
  const current = Array.from({ length: 24 }, (_, i) => row('p' + i))
  const first = { ...row('lead', 9, '风景'), source: 'private', url: 'local' }
  const { root, page } = fixture(t,
    [row('lead', 1, '旧分类'), ...current, first, row('lead', 3)],
    [row('single', 1, '历史'), row('single', 2)])
  buildPages(root)
  const dir = decode(page('index'))
  parseHubPart(dir, 'preset', 'start')
  assert.equal(dir.total, 25)
  assert.equal(dir.count, 27)
  assert.deepEqual(dir.categories, ['风景', '人像'])
  assert.deepEqual(dir.first, [row('lead', 9, '风景'), ...current.slice(0, 23)])
  assert.equal(dir.more.length, 1)
  const second = decode(page(dir.more[0]))
  parseHubPart(second, 'preset', 'page')
  assert.deepEqual(second.entries, [current.at(-1), row('lead', 1, '旧分类'), row('lead', 3)])
  const table = decode(page(dir.search))
  parseHubPart(table, 'preset', 'search')
  assert.deepEqual(table.entries, [...dir.first, ...second.entries].map((r) =>
    [r.id, r.version, r.title, r.category, r.author, r.tags, r.description]))
  const single = decode(page('index', 'workflow'))
  assert.equal(single.total, 1)
  assert.equal(single.count, 2)
  assert.deepEqual(single.first, [row('single', 2), row('single', 1, '历史')])
  assert.deepEqual(single.categories, ['人像'])
  assert.deepEqual(single.more, [])
})

test('check accepts a different Brotli encoder and rejects wrong hashes, content, and references', (t) => {
  const { root, page } = fixture(t, [row('one')])
  buildPages(root)
  const dir = decode(page('index'))
  const original = dir.search
  const table = decode(page(original))
  const encode = (data) => brotliCompressSync(JSON.stringify(data), {
    params: { [constants.BROTLI_PARAM_QUALITY]: 0 },
  })
  const replace = (bytes) => {
    dir.search = sha(bytes)
    writeFileSync(page(dir.search), bytes)
    writeFileSync(page('index'), encode(dir))
  }
  replace(encode(table))
  assert.notEqual(original, dir.search)
  const check = () => buildPages(root, { check: true })
  const files = check()
  assert(!files.has('pages/presets/' + original + '.isidx'))
  assert.equal(files.get('pages/presets/index.isidx'), sha(readFileSync(page('index'))))
  writeFileSync(page(dir.search), 'changed')
  assert.throws(check, /isidx/)
  table.entries[0][0] = 'two'
  replace(encode(table))
  assert.throws(check, /与源索引不符/)
  dir.search = '../../secret'
  writeFileSync(page('index'), encode(dir))
  assert.throws(check, /摘要/)
})

test('up to 10,000 versions, including final partial page, and empty workflow catalog', (t) => {
  const rows = Array.from({ length: 10000 }, (_, i) => row('item-' + i))
  const { root, page, put } = fixture(t, rows)
  buildPages(root)
  const dir = parseHubPart(decode(page('index')), 'preset', 'start')
  assert.equal(dir.more.length, 416)
  assert.deepEqual(decode(page(dir.more.at(-1))).entries, rows.slice(-16))
  assert.equal(decode(page(dir.search)).entries.length, 10000)
  const empty = decode(page('index', 'workflow'))
  assert.equal(empty.count, 0)
  assert.deepEqual(decode(page(empty.search, 'workflow')).entries, [])
  put('presets/index.json', index('preset', [...rows, row('extra')]))
  assert.throws(() => buildPages(root), /共享库/)
})

test('static build includes only reachable assets and refuses extra files in its output', (t) => {
  const encoded = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'
  const image = Buffer.from(encoded, 'base64')
  const url = 'data:image/webp;base64,' + encoded
  const pair = JSON.stringify({ before: url, after: url })
  const item = JSON.stringify({ format: 'ImageStride', version: 2, preset: { name: '自然光' } })
  const entry = { ...row('one'), sha256: sha(item), previewSha256: sha(pair) }
  const { root, put, page } = fixture(t, [entry])
  put('presets/one/1.islook', item)
  put('presets/one/1.preview.json', pair)
  const webp = 'previews/' + sha(image) + '.webp'
  const mapping = { beforeSha256: sha(image), afterSha256: sha(image) }
  put(webp, image)
  put('previews/map.json', '{}')
  assert.throws(() => buildPages(root), /缺少 WebP/)
  put('previews/map.json', JSON.stringify({ [sha(pair)]: mapping }))
  put('previews/' + sha('unused') + '.webp', 'unused')
  put('pages/presets/' + sha('secret') + '.isidx', 'secret')
  put('community/wrangler.toml', 'private')
  mkdirSync(join(root, 'scripts'))
  for (const name of ['catalog', 'hub-index', 'keywords', 'preview', 'pages'])
    copyFileSync(new URL('./' + name + '.mjs', import.meta.url), join(root, 'scripts', name + '.mjs'))
  copyFileSync(new URL('../community/static.mjs', import.meta.url), join(root, 'community/static.mjs'))
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: 'pipe' })
  run('scripts/pages.mjs')
  const dir = decode(page('index'))
  assert.deepEqual(dir.first, [{ ...entry, ...mapping }])
  run('scripts/pages.mjs', '--check')
  run('community/static.mjs')
  const target = join(root, 'community/.public')
  const files = readdirSync(target, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile()).map((item) => item.name)
  assert.equal(files.length, 10)
  assert.deepEqual(readdirSync(join(target, 'previews')), [sha(image) + '.webp'])
  assert.deepEqual(readdirSync(join(target, 'pages/presets')).sort(), [dir.search + '.isidx', 'index.isidx'])
  put('community/.public/secret', 'unlisted')
  assert.throws(() => run('community/static.mjs'), /额外的文件/)
  put(webp, 'changed')
  assert.throws(() => buildPages(root, { check: true }), /webp/)
})
