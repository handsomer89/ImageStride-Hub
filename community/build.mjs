// Run only against the reviewed preset index. No runtime fetch or client-provided URL.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseHubIndex } from '../scripts/hub-index.mjs'

const path = new URL('../presets/index.json', import.meta.url)
const preset = parseHubIndex(readFileSync(path, 'utf8'), 'preset')
  .map(({ id, version }) => id + '.' + version)
  .sort()
const output = new URL('allowlist.json', import.meta.url)
const json = JSON.stringify({ preset }, null, 2) + '\n'
if (process.argv.includes('--check')) {
  if (readFileSync(output, 'utf8').replaceAll('\r\n', '\n') !== json)
    throw Error('索引与允许列表不一致，请审核后重新运行 node build.mjs。')
} else writeFileSync(output, json)
