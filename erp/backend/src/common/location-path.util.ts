/** 库位路径：优先用货架结构，结构不完整时从库位编码末段还原，避免返回空路径或残缺路径。 */
export function locationPath(location: {
  locationCode?: string | null
  aisle?: string | null
  rack?: string | null
  level?: string | null
  bin?: string | null
}) {
  const aisle = String(location.aisle ?? '').trim()
  const rack = String(location.rack ?? '').trim()
  const level = String(location.level ?? '').trim()
  const bin = String(location.bin ?? '').trim()
  if (aisle && rack && bin) return [aisle, rack, level, bin].filter(Boolean).join('-')
  const code = String(location.locationCode ?? '').trim()
  const parts = code.split('-').map(part => part.trim()).filter(Boolean)
  if (parts.length >= 3) return parts.slice(-3).join('-')
  return code
}
