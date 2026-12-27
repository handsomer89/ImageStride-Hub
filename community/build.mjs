// Run only against reviewed indexes. No runtime fetch or client-provided URL.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseHubIndex } from '../scripts/hub-index.mjs'

const allowed = {}
for (const kind of ['preset', 'workflow']) {
  const path = new URL('../' + kind + 's/index.json', import.meta.url)
  allowed[kind] = parseHubIndex(readFileSync(path, 'utf8'), kind)
    .map(({ id, version }) => id + '.' + version)
    .sort()
}
const output = new URL('allowlist.json', import.meta.url)
const json = JSON.stringify(allowed, null, 2) + '\n'
if (process.argv.includes('--check')) {
  if (readFileSync(output, 'utf8').replaceAll('\r\n', '\n') !== json)
    throw Error('索引与允许列表不一致，请审核后重新运行 node build.mjs。')
} else writeFileSync(output, json)
