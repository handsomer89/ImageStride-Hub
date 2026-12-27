// Run node scripts/pages.mjs after updating the reviewed v1 indexes and preview map.
// --check validates the committed bytes without recompressing them on another Node version.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { pageSize, parseHubIndex } from './hub-index.mjs'
import { previewByteLimit, validPreview } from './preview.mjs'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const encode = (value) => Buffer.from(JSON.stringify(value))
const compress = (bytes) => brotliCompressSync(bytes, {
  params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
    [constants.BROTLI_PARAM_QUALITY]: 9,
    [constants.BROTLI_PARAM_LGWIN]: 22,
  },
})

function directory(path, create = false) {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path)
  assert(lstatSync(path).isDirectory(), path)
}

function read(path, limit = Infinity) {
  const info = lstatSync(path)
  assert(info.isFile() && info.size <= limit, path)
  return readFileSync(path)
}

function write(path, bytes) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info) assert(info.isFile() && info.nlink === 1, path)
  writeFileSync(path, bytes)
}

function decompress(bytes, maxOutputLength) {
  const { buffer, engine } = brotliDecompressSync(bytes, { info: true, maxOutputLength })
  assert.equal(engine.bytesWritten, bytes.length, '压缩索引末尾有多余内容。')
  return buffer
}

function publishPages(root, kind, rows, files, check) {
  // Replacing a Map value preserves the position of the first version of each id.
  const latest = new Map()
  for (const row of rows) {
    if (row.version > (latest.get(row.id)?.version ?? 0)) latest.set(row.id, row)
  }
  const current = [...latest.values()]
  const all = current.concat(rows.filter((row) => latest.get(row.id) !== row))
  const prefix = 'pages/' + kind + 's/'
  directory(join(root, 'pages', kind + 's'), !check)
  const name = prefix + 'index.isidx'
  const path = join(root, name)
  const index = check ? read(path, 2 * 1024 * 1024) : undefined
  const json = check ? decompress(index, 2 * 1024 * 1024) : undefined
  const stored = check ? JSON.parse(json.toString('utf8')) : undefined
  if (check) assert(Array.isArray(stored?.more), name)

  function chunk(value, digest) {
    const expected = encode(value)
    const bytes = check ? undefined : compress(expected)
    const hash = check ? digest : sha(bytes)
    assert(isDigest(hash), name + ' 缺少有效的分页或搜索摘要。')
    const file = prefix + hash + '.isidx'
    const dest = join(root, file)
    if (check) {
      const body = read(dest, expected.length + 1024)
      assert.equal(sha(body), hash, file)
      assert(decompress(body, expected.length).equals(expected), file + ' 与源索引不符。')
    } else write(dest, bytes)
    files.set(file, hash)
    return hash
  }

  const more = []
  for (let offset = pageSize; offset < all.length; offset += pageSize) {
    const entries = all.slice(offset, offset + pageSize)
    more.push(chunk({ format: 'ImageStridePage', version: 2, kind, entries }, stored?.more[more.length]))
  }
  const entries = all.map(({ id, version, title, category, author, tags, description }) =>
    [id, version, title, category, author, tags, description])
  const search = chunk({ format: 'ImageStrideSearch', version: 2, kind, entries }, stored?.search)
  const expected = encode({
    format: 'ImageStrideDirectory', version: 2, kind,
    total: current.length, count: all.length,
    categories: [...new Set(current.map((row) => row.category))],
    first: all.slice(0, pageSize), more, search,
  })
  if (check) {
    assert(json.equals(expected), name + ' 与源索引不符，请重新生成。')
    files.set(name, sha(index))
  } else {
    const bytes = compress(expected)
    write(path, bytes)
    files.set(name, sha(bytes))
  }
}

// Return only reachable assets. The conversion map and unrelated files stay private.
export function buildPages(root, { check = false } = {}) {
  const files = new Map()
  let previews
  function webp(digest) {
    assert(isDigest(digest), '预览图摘要无效。')
    const name = 'previews/' + digest + '.webp'
    const bytes = read(join(root, name), previewByteLimit)
    assert.equal(sha(bytes), digest, name)
    files.set(name, digest)
    return 'data:image/webp;base64,' + bytes.toString('base64')
  }

  directory(join(root, 'pages'), !check)
  for (const kind of ['preset', 'workflow']) {
    const dir = join(root, kind + 's')
    directory(dir)
    const rows = parseHubIndex(read(join(dir, 'index.json')).toString('utf8'), kind)
    const entries = rows.map(({ kind: _kind, ...entry }) => {
      if (!entry.previewSha256) return entry
      if (!previews) {
        directory(join(root, 'previews'))
        previews = JSON.parse(read(join(root, 'previews/map.json')).toString('utf8'))
        assert(previews && typeof previews === 'object' && !Array.isArray(previews), '预览映射无效。')
      }
      const pair = previews[entry.previewSha256]
      assert(pair, entry.id + ' 缺少 WebP 预览映射。')
      const { beforeSha256, afterSha256 } = pair
      assert(validPreview({ before: webp(beforeSha256), after: webp(afterSha256) }), entry.id + ' 预览无效。')
      return { ...entry, beforeSha256, afterSha256 }
    })
    publishPages(root, kind, entries, files, check)
  }
  return files
}

const script = fileURLToPath(import.meta.url)
if (process.argv[1] && !relative(process.argv[1], script)) {
  const { values: { check } } = parseArgs({ options: { check: { type: 'boolean' } } })
  const files = buildPages(dirname(dirname(script)), { check })
  const count = [...files.keys()].filter((name) => name.endsWith('.isidx')).length
  console.log(check ? '校验通过' : '生成完成', count, '份压缩索引，引用', files.size - count, '张 WebP 预览图。')
}
