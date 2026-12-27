// Maintainers: npm ci, then npm run previews (or npm run previews -- --check).
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import sharp from 'sharp'
import { parseHubIndex } from './hub-index.mjs'
import { previewByteLimit, previewEdgeLimit, validPreview } from './preview.mjs'

const { values: { check } } = parseArgs({ options: { check: { type: 'boolean' } } })
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const output = join(root, 'previews')
const indexLimit = 16 * 1024 * 1024
const sha = (data) => createHash('sha256').update(data).digest('hex')
const webp = 'data:image/webp;base64,'
const sources = new Map()
const images = new Set()
const map = {}
let total = 0
let size = 0

function read(file, limit) {
  const stat = lstatSync(file)
  assert(stat.isFile() && stat.size <= limit, file + ' 文件类型或大小不符')
  return readFileSync(file)
}

// Only the map is mutable. A different file under an existing hash must be investigated.
function publish(name, bytes) {
  const file = join(output, name)
  if (check || lstatSync(file, { throwIfNoEntry: false })) {
    const current = read(file, name === 'map.json' ? indexLimit : previewByteLimit)
    if (bytes.equals(current)) return
    assert(!check && name === 'map.json', name + ' 内容与预期不符')
    assert.equal(lstatSync(file).nlink, 1, name + ' 不能是硬链接')
    writeFileSync(file, bytes)
  } else writeFileSync(file, bytes, { flag: 'wx' })
}

// Derive the expected hashes even in check mode so swapping two valid images fails.
async function compact(url) {
  const input = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
  const key = sha(input)
  // Keep only hashes in memory across pairs, even for a full catalog.
  const cached = sources.get(key)
  if (cached) return { key, digest: cached, bytes: read(join(output, cached + '.webp'), previewByteLimit) }
  const options = { limitInputPixels: previewEdgeLimit ** 2, failOn: 'warning' }
  const bytes = url.startsWith(webp)
    ? input
    : await sharp(input, options).webp({ quality: 84, effort: 6, smartSubsample: true }).toBuffer()
  // Fully decode the frame, including pass-through WebP submissions.
  await sharp(bytes, options).raw().toBuffer()
  return { key, digest: sha(bytes), bytes }
}

if (!check && !lstatSync(output, { throwIfNoEntry: false })) mkdirSync(output)
assert(lstatSync(output).isDirectory(), output + ' 目录无效')
for (const kind of ['preset', 'workflow']) {
  const dir = join(root, kind + 's')
  assert(lstatSync(dir).isDirectory(), dir + ' 目录无效')
  const rows = parseHubIndex(read(join(dir, 'index.json'), indexLimit).toString('utf8'), kind)
  const expected = new Set()
  for (const { id, version, previewSha256 } of rows) {
    if (!previewSha256) continue
    const name = id + '/' + version + '.preview.json'
    expected.add(name)
    assert(lstatSync(join(dir, id)).isDirectory(), id + ' 目录无效')
    const data = read(join(dir, name), 260 * 1024)
    assert.equal(sha(data), previewSha256, name + ' 摘要不符')
    total += data.length
    if (map[previewSha256]) continue
    const pair = JSON.parse(data)
    assert(validPreview(pair), name + ' 原预览格式不符')
    const before = await compact(pair.before)
    const after = pair.before === pair.after ? before : await compact(pair.after)
    const encoded = {
      before: webp + before.bytes.toString('base64'),
      after: webp + after.bytes.toString('base64'),
    }
    assert(validPreview(encoded), name + ' WebP 格式或大小不符')
    for (const { key, digest, bytes } of [before, after]) {
      if (!images.has(digest)) {
        publish(digest + '.webp', bytes)
        images.add(digest)
        size += bytes.length
      }
      sources.set(key, digest)
    }
    map[previewSha256] = { beforeSha256: before.digest, afterSha256: after.digest }
  }
  for (const name of readdirSync(dir, { recursive: true })) {
    if (name.endsWith('.preview.json')) assert(expected.has(name.replaceAll('\\', '/')), name + ' 未列入索引')
  }
}

const manifest = Buffer.from(JSON.stringify(map, null, 2) + '\n')
assert(size <= total, '压缩后图片总体积增加')
for (const name of readdirSync(output)) {
  assert(name === 'map.json' || (name.endsWith('.webp') && images.has(name.slice(0, -5))), name + ' 未引用')
}
publish('map.json', manifest)
console.log(
  Object.keys(map).length, '组预览，', total, '字节 →', images.size, '张 WebP，',
  size, '字节，映射', manifest.length, '字节',
)
