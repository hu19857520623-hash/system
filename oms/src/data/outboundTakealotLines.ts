export interface TakealotOutboundLine {
  id: string
  sku: string
  name: string
  qty: number
  declaredName: string
  declaredValue: number
  note: string
  source?: 'manual' | 'takealot'
  needsRelabel: boolean
}

/**
 * Merges Takealot-parsed lines into the current outbound form lines without
 * re-inserting SKUs that the user explicitly deleted or cleared.
 */
export function mergeTakealotGeneratedLines<T extends TakealotOutboundLine>(
  previous: T[],
  mapped: T[],
  dismissedSkus: ReadonlySet<string>,
): T[] {
  const existingBySku = new Map(previous.map(line => [line.sku, line]))
  const activeMapped = mapped.filter(line => !dismissedSkus.has(line.sku) || existingBySku.has(line.sku))
  const activeMappedSkus = new Set(activeMapped.map(line => line.sku))
  const merged = activeMapped.map(line => {
    const existing = existingBySku.get(line.sku)
    if (!existing) return line
    return {
      ...line,
      id: existing.id,
      qty: existing.qty,
      declaredName: existing.declaredName || line.declaredName,
      declaredValue: existing.declaredValue || line.declaredValue,
      note: existing.note || line.note,
      source: existing.source === 'manual' ? 'manual' : line.source,
      needsRelabel: existing.needsRelabel,
    } as T
  })
  const next = [
    ...previous.filter(line => line.source !== 'takealot' && !activeMappedSkus.has(line.sku)),
    ...merged,
  ]
  if (
    next.length === previous.length
    && next.every((item, index) => {
      const prev = previous[index]
      return prev
        && item.id === prev.id
        && item.sku === prev.sku
        && item.qty === prev.qty
        && item.name === prev.name
        && item.declaredName === prev.declaredName
        && item.declaredValue === prev.declaredValue
        && item.note === prev.note
        && item.source === prev.source
        && item.needsRelabel === prev.needsRelabel
    })
  ) {
    return previous
  }
  return next
}

/**
 * Determines whether a Takealot validation row should skip the SKU-label
 * presence check: either a matching 990-barcode line (or resolved SKU line) is
 * marked as not needing relabel, or the user explicitly removed that
 * auto-generated SKU from the shipment.
 */
export function shouldSkipTakealotSkuLabelIssue(input: {
  barcode: string
  resolvedSku: string
  lines: ReadonlyArray<Pick<TakealotOutboundLine, 'sku' | 'needsRelabel'>>
  dismissedSkus: ReadonlySet<string>
  anyNeedsRelabel: boolean
  displaySkuForLine?: (sku: string) => string
}): boolean {
  const { barcode, resolvedSku, lines, dismissedSkus, anyNeedsRelabel, displaySkuForLine } = input
  const barcodeLine = lines.find(line =>
    line.sku === barcode || (displaySkuForLine ? displaySkuForLine(line.sku) === barcode : false),
  )
  if (barcodeLine) return barcodeLine.needsRelabel === false
  if (resolvedSku) {
    const matchedLine = lines.find(line => line.sku === resolvedSku)
    if (matchedLine) return matchedLine.needsRelabel === false
    if (dismissedSkus.has(resolvedSku)) return true
  }
  return !anyNeedsRelabel
}
