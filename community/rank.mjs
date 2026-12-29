import { pageSize, parseHubPart } from '../scripts/hub-index.mjs'

// Only these fixed SQL identifiers may enter the query text.
const orders = {
  downloads: ['rank_downloads', 'download_key'],
  likes: ['rank_likes', 'like_key'],
  rating: ['rank_rating', 'rating_key'],
}
const cursor = /^(-1|0|[1-9][0-9]{0,9})(\.[0-9]{1,18})?_([0-9]{1,4})$/
const fields = new Set(['order', 'catalog', 'after', 'include', 'brief'])

function parameters(url) {
  if (url.search.length > 2700 || !/^\?[a-z]+=[a-z0-9_.-]*(?:&[a-z]+=[a-z0-9_.-]*)*$/.test(url.search)) return
  const values = Object.create(null)
  for (const [key, value] of url.searchParams) {
    if (!fields.has(key) || Object.hasOwn(values, key)) return
    values[key] = value
  }
  const { order, catalog, include, after } = values
  if (!Object.hasOwn(orders, order) || !/^[0-9a-f]{64}$/.test(catalog)) return
  if (values.brief !== undefined && values.brief !== '1') return
  const brief = values.brief === '1'
  if (include !== undefined && (include.length > 2500 || !/^[a-f0-9]*$/.test(include))) return
  if (after === undefined) return { order, catalog, include, brief }
  const match = cursor.exec(after)
  if (!match) return
  const score = Number(match[1] + (match[2] ?? ''))
  if (order === 'rating') {
    if (score !== -1 && (score < 1 || score > 5)) return
  } else if (match[2] || score < 0) return
  return { order, catalog, include, brief, score, position: Number(match[3]) }
}

function validSelection(total, include, position) {
  if (position !== undefined && position >= total) return false
  if (include === undefined) return true
  if (include.length !== Math.ceil(total / 4)) return false
  if (total % 4 && parseInt(include.at(-1), 16) >= 1 << total % 4) return false
  return position === undefined || !!(parseInt(include[position >> 2], 16) & (1 << position % 4))
}

export function row(data = {}) {
  const { downloads = 0, likes = 0, ratingCount = 0, ratingSum = 0, liked = 0, myRating = 0 } = data
  return { downloads, likes, ratingCount, ratingSum, liked: Boolean(liked), myRating }
}

export async function rankPage(DB, actor, url, allowed) {
  const kind = 'preset'
  const query = parameters(url)
  if (!query) return { error: 400 }
  const { order, catalog, position, score, include } = query
  const [index, key] = orders[order]
  // Resolve the active snapshot once, before entering its index range.
  // A stale catalog or invalid bitmap length must not read ranking rows.
  const params = [actor, kind, kind, catalog]
  let snapshot = 'SELECT catalog FROM rank_catalog WHERE kind = ? AND catalog = ?'
  if (include !== undefined) {
    snapshot += ' AND ((total + 3) >> 2) = ?'
    params.push(include.length)
  }
  if (position !== undefined) {
    snapshot += ' AND total > ?'
    params.push(position)
  }
  const filters = ['r.kind = ?', 'r.catalog = (' + snapshot + ')']
  if (position !== undefined) {
    // A lexicographic index seek also skips ties before this position.
    filters.push('(r.' + key + ', r.position) > (?, ?)')
    params.push(-score, position)
  }
  if (include !== undefined) {
    // Position is part of every ranking index. Test one nibble on the
    // index before fetching the entry and this installation's two flags.
    // The validated ASCII bitmap is byte-addressable; substring on a
    // BLOB avoids counting UTF-8 code points on every index step.
    const nibble = 'CAST(substr(CAST(? AS BLOB), 1 + (r.position >> 2), 1) AS TEXT)'
    filters.push("((instr('0123456789abcdef', " + nibble + ') - 1) & (1 << (r.position & 3))) <> 0')
    params.push(include)
  }
  // D1 batches are transactional: the snapshot check and the ranking page
  // must agree even when a catalog is being published. An empty bitmap
  // only needs the snapshot lookup.
  const statements = [DB.prepare('SELECT catalog, total FROM rank_catalog WHERE kind = ?').bind(kind)]
  if (include === undefined || /[1-9a-f]/.test(include)) {
    const sql =
      'SELECT r.item, r.entry, r.position, r.downloads, r.likes, r.ratingCount, r.ratingSum, ' +
      'coalesce(a.liked, 0) AS liked, coalesce(a.rating, 0) AS myRating ' +
      'FROM rank_items AS r INDEXED BY ' +
      index +
      ' LEFT JOIN activity AS a ' +
      'ON a.kind = r.kind AND a.item = r.item AND a.actor = ? ' +
      'WHERE ' +
      filters.join(' AND ') +
      ' ORDER BY r.' +
      key +
      ', r.position LIMIT 25'
    statements.push(DB.prepare(sql).bind(...params))
  }
  const [metadata, page] = await DB.batch(statements)
  const current = metadata.results[0]
  if (!current || current.catalog !== catalog) return { error: 409 }
  if (!validSelection(current.total, include, position)) return { error: 400 }
  const results = page?.results ?? []
  const selected = results.slice(0, pageSize)
  const entries = parseHubPart(
    {
      format: 'ImageStridePage',
      version: 2,
      kind,
      entries: selected.map((result) => JSON.parse(result.entry)),
    },
    kind,
    'page',
  )
  const rows = {}
  for (const [i, result] of selected.entries()) {
    const item = entries[i].id + '.' + entries[i].version
    if (result.item !== item || !allowed.has(item)) return { error: 409 }
    // The client already has the first directory page for this snapshot.
    // Only compact the response after validating the full public entry.
    if (query.brief && result.position < pageSize) entries[i] = item
    if (!query.brief || result.downloads || result.likes || result.ratingCount) rows[item] = row(result)
  }
  if (results.length <= pageSize) return { entries, rows }
  const last = selected.at(-1)
  const metric =
    order === 'rating' ? (last.ratingCount ? last.ratingSum / last.ratingCount : -1) : last[order]
  return { entries, rows, next: metric + '_' + last.position }
}
