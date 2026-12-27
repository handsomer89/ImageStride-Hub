// Build a shareable, versioned entry from a file that has already been reviewed.
// No network requests, credentials or third-party modules.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, extname } from 'node:path'
import { parseArgs } from 'node:util'
import { hubCode, parseHubIndex } from './hub-index.mjs'
import { validPreview } from './preview.mjs'
import { normalizeKeywords } from './keywords.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const libraries = { preset: 'islook', workflow: 'isflow', model: '' }
const read = (file) => readFileSync(file, 'utf8')
const encode = (item, compact = false) => JSON.stringify(item, null, compact ? 0 : 2) + '\n'
const sha = (data) => createHash('sha256').update(data).digest('hex')
const size = (s, n) => assert(Buffer.byteLength(s) <= n, '文件过大')
function dataFor(kind, file) {
  size(file, kind === 'preset' ? 1048576 : 98304)
  const json = JSON.parse(file)
  const preset = kind === 'preset'
  assert.equal(json.format, preset ? 'ImageStride' : 'ImageStride Workflow')
  assert.equal(json.version, preset ? 2 : 1)
  assert.deepEqual(Object.keys(json).sort(), ['format', kind, 'version'].sort())
  const data = json[kind]
  if (!preset) assert(file.length <= 24576, '工作流体积过大')
  assert(data && typeof data.name === 'string' && data.name.trim())
  assert(!('hubCode' in data) && !('preview' in data), '须分离预览图并去除本机共享信息。')
  assert(
    !/(?:data:image|file:\/\/|https?:\/\/|[a-z]:\\\\|github_pat_|gh[pousr]_)/i.test(file),
    '请检查文件路径、图片或令牌。',
  )
  return data.name
}

function verify(kind) {
  const dir = join(root, kind + 's')
  const index = read(join(dir, 'index.json'))
  size(index, 16 * 1024 * 1024)
  const rows = parseHubIndex(index, kind)
  const expected = new Set(['index.json'])
  const check = (name, digest) => {
    const file = join(dir, name)
    assert(lstatSync(file).isFile(), name)
    const bytes = readFileSync(file)
    assert.equal(sha(bytes), digest, name + ' 校验失败')
    expected.add(name)
    return bytes.toString('utf8')
  }
  for (const row of rows) {
    const path = row.id + '/' + row.version
    if (kind !== 'model') {
      const text = check(path + '.' + libraries[kind], row.sha256)
      assert.equal(dataFor(kind, text), row.title, path + ' 名称不符')
    }
    if (row.previewSha256) {
      const text = check(path + '.preview.json', row.previewSha256)
      size(text, 260 * 1024)
      assert(validPreview(JSON.parse(text)), path + ' 预览格式不符')
    }
  }
  for (const child of readdirSync(dir, { recursive: true })) {
    const info = lstatSync(join(dir, child))
    assert(!info.isSymbolicLink(), '不能提交链接')
    if (!info.isDirectory()) assert(expected.has(child.replaceAll('\\', '/')), child + ' 没有列入索引')
  }
  console.log(kind, rows.length, '条目，含', rows.filter((row) => row.previewSha256).length, '套预览图')
}

function add() {
  const { values: v, positionals } = parseArgs({
    args: process.argv.slice(3),
    allowPositionals: true,
    options: Object.fromEntries(
      ['id', 'version', 'category', 'author', 'description', 'tags', 'preview'].map((name) => [
        name,
        { type: 'string' },
      ]),
    ),
  })
  assert.equal(positionals.length, 1, '请指定导出的预设或工作流')
  const file = resolve(positionals[0])
  const kind = Object.keys(libraries).find((k) => libraries[k] && extname(file) === '.' + libraries[k])
  assert(kind, '仅支持单款 .islook 或 .isflow')
  const id = v.id,
    version = Number(v.version ?? 1)
  const code = hubCode({ kind, id, version })
  const dir = join(root, kind + 's'),
    indexFile = join(dir, 'index.json')
  const index = JSON.parse(read(indexFile))
  assert(!index.entries.some((x) => x.id === id && x.version >= version), '请保留旧版本并增加版本号。')
  const src = read(file)
  size(src, 1048576)
  const data = JSON.parse(src)
  const pair = v.preview ? JSON.parse(read(resolve(v.preview))) : data[kind]?.preview
  if (data[kind]) delete data[kind].preview
  const tags = normalizeKeywords([...(kind === 'preset' ? (data.preset.keywords ?? []) : []), v.tags ?? ''])
  if (kind === 'preset') data.preset.keywords = tags
  const payload = encode(data)
  const row = {
    id,
    version,
    title: dataFor(kind, payload),
    category: v.category,
    author: v.author,
    description: v.description,
    tags,
    sha256: sha(payload),
  }
  if (pair !== undefined) {
    assert(validPreview(pair), '请检查双图及大小。')
    row.previewSha256 = sha(encode(pair, true))
  }
  index.entries.push(row)
  const next = encode(index)
  size(next, 16 * 1024 * 1024)
  parseHubIndex(next, kind)
  const target = join(dir, id)
  if (existsSync(target)) assert(lstatSync(target).isDirectory())
  else mkdirSync(target)
  const path = join(target, String(version))
  const files = [[path + '.' + libraries[kind], payload]]
  if (pair) files.push([path + '.preview.json', encode(pair, true)])
  for (const [f] of files) assert(!existsSync(f), f + ' 已有文件')
  for (const [f, body] of files) writeFileSync(f, body, { flag: 'wx' })
  writeFileSync(indexFile, next)
  console.log('收录后可用', code)
  verify(kind)
}

for (const kind of Object.keys(libraries)) verify(kind)
if (process.argv[2] === 'add') add()
else assert(!process.argv[2] || process.argv[2] === 'check', '命令仅限 check 或 add')
