export const keywordLimit = 12
export const keywordLengthLimit = 16
export const keywordSeparators = /[\s,，、;；#＃]+/u
export function normalizeKeywords(raw) {
  const result = []
  const seen = new Set()
  for (const input of Array.isArray(raw) ? raw : [raw]) {
    if (typeof input !== 'string') continue
    for (const word of input.split(keywordSeparators)) {
      if (!word || word.length > keywordLengthLimit * 2 || [...word].length > keywordLengthLimit) continue
      if (/[\p{Cc}\p{Cf}\p{Cs}<>\\/:|?*"]|^\.+$|\bwww\./iu.test(word)) continue
      const key = word.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push(word)
      if (result.length === keywordLimit) return result
    }
  }
  return result
}
