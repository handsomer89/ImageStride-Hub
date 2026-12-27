// Keep private configuration and third-party files out of the public directory.
import '../scripts/catalog.mjs'
import { parseHubIndex } from '../scripts/hub-index.mjs'
import { buildPages } from '../scripts/pages.mjs'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdirSync, lstatSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const service = dirname(fileURLToPath(import.meta.url))
const root = dirname(service)
const target = join(service, '.public')
// Keep just the allowlist in memory, even for catalogs with thousands of previews.
const contents = buildPages(root, { check: true })
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
for (const [kind, format] of Object.entries({ preset: 'islook', workflow: 'isflow', model: null })) {
  const catalog = kind + 's/index.json'
  const index = readFileSync(join(root, catalog))
  contents.set(catalog, sha(index))
  for (const row of parseHubIndex(index.toString('utf8'), kind)) {
    const prefix = kind + 's/' + row.id + '/' + row.version
    for (const [suffix, digest] of [
      [format, row.sha256],
      ['preview.json', row.previewSha256],
    ]) {
      if (!digest || !suffix) continue
      const name = prefix + '.' + suffix
      contents.set(name, digest)
    }
  }
}

function checkExisting(folder, prefix = '') {
  const info = lstatSync(folder)
  assert(info.isDirectory() && !info.isSymbolicLink(), folder)
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, item.name),
      name = prefix + item.name
    assert(!item.isSymbolicLink(), name)
    if (item.isDirectory()) checkExisting(path, name + '/')
    else
      assert(
        item.isFile() && contents.has(name) && lstatSync(path).nlink === 1,
        '额外的文件，请在干净副本中重建 ' + name,
      )
  }
}
if (existsSync(target)) checkExisting(target)
else mkdirSync(target)
for (const [name, digest] of contents) {
  const bytes = readFileSync(join(root, name))
  assert.equal(sha(bytes), digest, name)
  const path = join(target, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}
checkExisting(target)
console.log('静态源文件共', contents.size, '份。')
