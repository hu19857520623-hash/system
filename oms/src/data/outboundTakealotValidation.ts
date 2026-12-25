import {
  TAKEALOT_ATTACHMENT_KINDS,
  type FileAttachment,
  type PlatformSkuMapping,
  type TakealotAttachmentKind,
} from './mockData'
import {
  resolvePlatformBarcodes,
  type PlatformBarcodeResolution,
} from './platformBindingUtils'
import {
  takealotLabelPresenceIssues,
  takealotMissingFields,
  takealotParseConflicts,
  takealotParseWarnings,
  type TakealotDocKind,
  type TakealotParsedDoc,
} from './takealotDocParser'
import {
  isValidEan13,
  type TakealotLabelCrop,
  type TakealotLabelPdfResult,
} from './takealotLabelPdf'
import { shouldSkipTakealotSkuLabelIssue } from './outboundTakealotLines'

export const SHIP_WAREHOUSE_ID = 'jhb'
export const DEFAULT_TAKEALOT_DEST_WAREHOUSE = 'jhb3'

export const DOC_KIND_TO_FILE_TYPE: Record<string, TakealotAttachmentKind> = {
  '外箱标': TAKEALOT_ATTACHMENT_KINDS.outerLabel,
  'SKU 标签': TAKEALOT_ATTACHMENT_KINDS.skuLabel,
  '发货清单': TAKEALOT_ATTACHMENT_KINDS.deliveryList,
  '预约单': TAKEALOT_ATTACHMENT_KINDS.appointment,
  'TFS 面单': TAKEALOT_ATTACHMENT_KINDS.appointment,
}

export const FILE_TYPE_TO_DOC_KIND: Record<TakealotAttachmentKind, TakealotDocKind> = {
  outerLabel: '外箱标',
  skuLabel: 'SKU 标签',
  deliveryList: '发货清单',
  appointment: '预约单',
}

export interface OutboundLineItem {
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

export interface TakealotValidationRow {
  barcode: string
  title?: string
  expectedQty: number
  observedQty: number
  cropCount: number
  resolution: PlatformBarcodeResolution
  issues: string[]
}

export function buildTakealotValidationRows(params: {
  takealotParsedDoc: TakealotParsedDoc | null
  labelCrops: TakealotLabelCrop[]
  platformMappings: PlatformSkuMapping[]
  shipmentBindings: PlatformSkuMapping[]
  customerId?: string
  sellerId?: string
}): TakealotValidationRow[] {
  const {
    takealotParsedDoc,
    labelCrops,
    platformMappings,
    shipmentBindings,
    customerId,
    sellerId,
  } = params
  if (!takealotParsedDoc) return []
  const expected = new Map<string, { qty: number; title?: string }>()
  for (const item of takealotParsedDoc.lineItems) {
    const barcode = item.barcode || (/^\d{13}$/.test(item.sku) ? item.sku : '')
    if (!barcode || item.expectedQty == null) continue
    expected.set(barcode, {
      qty: item.expectedQty,
      title: item.productTitle,
    })
  }
  const observed = new Map<string, { qty: number; title?: string }>()
  for (const crop of labelCrops) {
    const current = observed.get(crop.barcode)
    observed.set(crop.barcode, {
      qty: (current?.qty || 0) + 1,
      title: current?.title || crop.title,
    })
  }
  const barcodes = [...new Set([...expected.keys(), ...observed.keys()])]
  const resolutions = new Map(
    resolvePlatformBarcodes(barcodes, {
      mappings: [
        ...platformMappings.filter(m => !shipmentBindings.some(local => local.platformBarcode === m.platformBarcode)),
        ...shipmentBindings,
      ],
      customerId,
      sellerId,
      platform: 'Takealot',
    }).map(resolution => [resolution.barcode, resolution]),
  )

  return barcodes.map(barcode => {
    const expectedQty = expected.get(barcode)?.qty || 0
    const observedQty = observed.get(barcode)?.qty || 0
    const resolution = resolutions.get(barcode)
      ?? {
        barcode,
        status: 'unmatched' as const,
        mappings: [],
        reason: '未执行条码匹配',
      }
    const issues: string[] = []
    if (!isValidEan13(barcode)) issues.push('EAN-13 无效')
    issues.push(...takealotLabelPresenceIssues(expectedQty, observedQty))
    if (resolution.status === 'unmatched') issues.push('未绑定')
    if (resolution.status === 'ambiguous') issues.push('映射不唯一')
    return {
      barcode,
      title: expected.get(barcode)?.title || observed.get(barcode)?.title,
      expectedQty,
      observedQty,
      cropCount: observedQty,
      resolution,
      issues,
    }
  })
}

export function buildTakealotGeneratedLines(
  rows: TakealotValidationRow[],
  defaultNeedsRelabel = false,
): OutboundLineItem[] {
  const grouped = new Map<string, OutboundLineItem>()
  for (const row of rows) {
    if (row.expectedQty <= 0 || row.resolution.status !== 'resolved') continue
    const multiplier = row.resolution.mapping.lines[0]?.qty || 1
    const product = row.resolution.product
    const current = grouped.get(product.internalSku)
    if (current) {
      current.qty += row.expectedQty * multiplier
      continue
    }
    grouped.set(product.internalSku, {
      id: `takealot-${product.internalSku}`,
      sku: product.internalSku,
      name: product.name,
      qty: row.expectedQty * multiplier,
      declaredName: product.declaredNameEn || product.name,
      declaredValue: product.declaredValue || product.price || 0,
      note: `Takealot ${row.barcode}`,
      source: 'takealot',
      needsRelabel: defaultNeedsRelabel,
    })
  }
  return [...grouped.values()]
}

export function summarizeTakealotDiagnostics(params: {
  attachments: FileAttachment[]
  documentItems: ReadonlyArray<{ fileType: TakealotAttachmentKind; label: string }>
  hasTakealotDocuments: boolean
  isTfs: boolean
  lines: OutboundLineItem[]
  dismissedTakealotSkus: Set<string>
  takealotParsedDoc: TakealotParsedDoc | null
  takealotValidationRows: TakealotValidationRow[]
  takealotLabelResults: Record<string, TakealotLabelPdfResult>
  parsedParts: Partial<TakealotParsedDoc>[]
  parseErrors: string[]
  displaySkuForLine: (sku: string) => string
}) {
  const {
    attachments,
    documentItems,
    hasTakealotDocuments,
    isTfs,
    lines,
    dismissedTakealotSkus,
    takealotParsedDoc,
    takealotValidationRows,
    takealotLabelResults,
    parsedParts,
    parseErrors,
    displaySkuForLine,
  } = params

  const sourceAttachmentTypes = new Set(
    attachments
      .filter(attachment => attachment.labelRole === 'sourceDocument')
      .map(attachment => attachment.fileType),
  )
  const hasSkuLabelSource = sourceAttachmentTypes.has(TAKEALOT_ATTACHMENT_KINDS.skuLabel)
  const labelCountBySku = new Map<string, number>()
  for (const attachment of attachments) {
    if (attachment.labelRole === 'unitCrop' && attachment.sku) {
      const sku = attachment.sku.trim()
      labelCountBySku.set(sku, (labelCountBySku.get(sku) || 0) + 1)
    }
  }
  const anyNeedsRelabel = lines.some(line => line.needsRelabel)
  const skuLabelRequired = hasTakealotDocuments && anyNeedsRelabel
  const skipSkuLabelQtyIssue = (row: TakealotValidationRow) => {
    const resolvedSku = row.resolution.status === 'resolved' ? row.resolution.product.internalSku : ''
    return shouldSkipTakealotSkuLabelIssue({
      barcode: row.barcode,
      resolvedSku,
      lines,
      dismissedSkus: dismissedTakealotSkus,
      anyNeedsRelabel,
      displaySkuForLine,
    })
  }
  const rowDisplayIssues = (row: TakealotValidationRow) => {
    if (!skipSkuLabelQtyIssue(row)) return row.issues
    return row.issues.filter(issue => !issue.startsWith('缺少') && !issue.startsWith('多出'))
  }
  const missingTakealotDocs = documentItems
    .filter(item => {
      if (item.fileType === TAKEALOT_ATTACHMENT_KINDS.skuLabel) return false
      return !sourceAttachmentTypes.has(item.fileType)
    })
    .map(item => item.label)
  const missingSkuLabelDoc = skuLabelRequired && !hasSkuLabelSource
  const labelBlockingStates = Object.values(takealotLabelResults)
    .flatMap(result => result.blockingStates)
  const identityConflicts = takealotParseConflicts(parsedParts)
  const expectedTotal = takealotValidationRows.reduce((sum, row) => sum + row.expectedQty, 0)
  const observedTotal = takealotValidationRows.reduce((sum, row) => sum + row.observedQty, 0)

  // 强拦截：只要存在勾选需换标的 SKU，必须上传完整的 SKU 标签文件且张数与出库件数严格一致
  const relabelLabelBlockers: string[] = []
  if (skuLabelRequired) {
    if (!hasSkuLabelSource) {
      relabelLabelBlockers.push('已勾选需要换标的 SKU，但尚未上传 SKU 标签文件；请上传完整标签或取消换标')
    }
    for (const state of labelBlockingStates) {
      relabelLabelBlockers.push(state.message)
    }
    const relabelQtyBySku = new Map<string, number>()
    for (const line of lines) {
      if (!line.needsRelabel) continue
      const sku = line.sku.trim()
      if (!sku) continue
      relabelQtyBySku.set(sku, (relabelQtyBySku.get(sku) || 0) + line.qty)
    }
    if (hasSkuLabelSource) {
      for (const [sku, neededQty] of relabelQtyBySku) {
        const matchedCount = labelCountBySku.get(sku) || 0
        const shownSku = displaySkuForLine(sku)
        if (matchedCount < neededQty) {
          relabelLabelBlockers.push(
            `SKU ${shownSku} 需换标 ${neededQty} 件，仅匹配到 ${matchedCount} 张标签（少传/漏传 ${neededQty - matchedCount} 张），请补齐标签后再提交`,
          )
        } else if (matchedCount > neededQty) {
          relabelLabelBlockers.push(
            `SKU ${shownSku} 需换标 ${neededQty} 件，但匹配到 ${matchedCount} 张标签（多出 ${matchedCount - neededQty} 张），请核对标签与出库数量`,
          )
        }
      }
      for (const row of takealotValidationRows) {
        if (skipSkuLabelQtyIssue(row)) continue
        if (row.resolution.status === 'unmatched' && row.expectedQty > 0) {
          relabelLabelBlockers.push(`条码 ${row.barcode} 未匹配到仓库商品，无法匹配换标标签，请点「指定商品」或取消换标`)
        } else if (row.resolution.status === 'ambiguous' && row.expectedQty > 0) {
          relabelLabelBlockers.push(`条码 ${row.barcode} 匹配到多个商品，无法匹配换标标签，请点「指定商品」确认唯一仓库 SKU`)
        }
      }
    }
  }

  const takealotWarnings = [
    ...(takealotParsedDoc ? takealotParseWarnings(takealotParsedDoc) : []),
    ...takealotValidationRows
      .filter(row => skipSkuLabelQtyIssue(row))
      .flatMap(row => rowDisplayIssues(row).map(issue => `${row.barcode}：${issue}`)),
    ...(takealotParsedDoc?.totalUnits != null && takealotParsedDoc.totalUnits !== expectedTotal
      ? [`预约单总件数 ${takealotParsedDoc.totalUnits} 与清单 ${expectedTotal} 不一致`]
      : []),
  ].filter((message, index, list) => list.indexOf(message) === index)
  const takealotValidationBlockers = [
    ...missingTakealotDocs.map(label => `缺少${label}`),
    ...parseErrors,
    ...identityConflicts,
    ...relabelLabelBlockers,
    ...(takealotParsedDoc
      ? takealotMissingFields(takealotParsedDoc, isTfs ? 'tfs' : 'takealot').map(field => `缺少${field}`)
      : ['尚未解析 Takealot 文件']),
  ].filter((message, index, list) => list.indexOf(message) === index)

  return {
    sourceAttachmentTypes,
    hasSkuLabelSource,
    labelCountBySku,
    anyNeedsRelabel,
    skuLabelRequired,
    skipSkuLabelQtyIssue,
    rowDisplayIssues,
    missingTakealotDocs,
    missingSkuLabelDoc,
    expectedTotal,
    observedTotal,
    takealotWarnings,
    takealotValidationBlockers,
  }
}
