
import { userFacingError } from '../utils/userFacingError'
import { displaySku, displaySkuText } from '../data/skuDisplay'
import { bindingStockSource } from '../data/bindingStockSource'
import { getErpCatalog } from '../api/erp'
import { useMemo, useState, useEffect, useRef } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { AlertTriangle, CheckCircle2, Link2, ListOrdered, Plus, Trash2, Upload, XCircle } from 'lucide-react'
import { Button, Card, MonoCode, Table } from '../components/ui'
import { FormSection, FormGrid, FormField, formInput, formSelect, formTextarea } from '../components/ui/form'
import {
  warehouseLabel,
  statusLabels,
  PLATFORM_OPTIONS, formatCurrency,
  TAKEALOT_ATTACHMENT_KINDS,
  type FileAttachment, type OutboundOrder, type OutboundType, type PlatformSkuMapping,
  type ShipmentSource, type StockSource, type TakealotAttachmentKind,
  OUTBOUND_TYPE_OPTIONS, outboundTypeFromLabel, outboundTypeLabel,
} from '../data/mockData'
import {
  getOutboundShippableQty,
  listShippableOutboundItems,
  refreshInventoryFromErp,
  resolveOutboundStockSource,
  useInventoryItems,
  useProducts,
  mergeErpCatalogIntoState,
} from '../data/inventoryStore'
import { addOutboundOrderOrThrow, applyErpOutboundToLocal, nextOutboundNo, submitOutboundWorkflow, useOutboundOrders } from '../data/outboundStore'
import { OutboundSubmitDialog } from '../components/outbound/OutboundSubmitDialog'
import { cancelErpOutbound, fetchErpOutboundByNo } from '../api/erp'
import { getCustomerCode, getCustomerIdForRole } from '../data/dataScope'
import {
  TAKEALOT_DOWNLOAD_ITEMS,
} from '../data/customerShipFlows'
import {
  findProductByCode,
  findTakealotStoresForSeller,
  pickTakealotStoreForBinding,
  resolvePlatformBarcodes,
  type PlatformBarcodeResolution,
} from '../data/platformBindingUtils'
import { applyTakealotShippingNoteBindings } from '../data/takealotAutoBind'
import { mappingBelongsToCustomer } from '../data/platformBarcodeScope'
import {
  calculateOutboundPreDeduct, warehouseIdToRegion,
  enabledDispatchRules, findDispatchRuleForRegion, regionLabel,
} from '../data/feeTemplates'
import { useFeeTemplates, getPriceTemplateForCustomer } from '../data/feeTemplateStore'
import { refreshBillingFromErp, useBilling } from '../data/billingStore'
import { useRole } from '../auth/RoleContext'
import { fileToAttachment, todayDateInput } from '../data/fileUtils'
import {
  describeTakealotParsed,
  detectTakealotDocKind,
  mergeTakealotParsed,
  parseTakealotDocumentText,
  parseTakealotFilename,
  takealotIdentityConflicts,
  takealotLabelPresenceIssues,
  takealotMissingFields,
  takealotParseConflicts,
  takealotParseWarnings,
  type TakealotDocKind,
  type TakealotParsedDoc,
} from '../data/takealotDocParser'
import { extractPdfTextFromFile, extractPdfTextModelFromFile, type TakealotPdfTextModel } from '../data/takealotPdfText'
import { parseTakealotDocumentModel } from '../data/takealotShipmentPdf'
import {
  isValidEan13,
  parseTakealotProductLabelPdf,
  type TakealotLabelPdfResult,
} from '../data/takealotLabelPdf'
import { importCsvFile } from '../data/csvImportExport'
import { reportLineImportResult } from '../utils/lineImportResult'
import {
  OUTBOUND_LINE_COLUMNS,
  downloadOutboundLineTemplate,
  parseOutboundLines,
} from '../data/importTemplates'
import { pageNotice } from '../utils/pageConfirm'
import { pageConfirm } from '../utils/pageConfirm'
import { ImportTemplateLegend } from '../components/ui/ImportTemplateLegend'
import PlatformBindingModal, { type BindingFormState } from '../components/platform/PlatformBindingModal'
import OutboundSkuPickerModal, { type OutboundSkuPickerConfirmRow } from '../components/outbound/OutboundSkuPickerModal'
import {
  setPlatformSkuMappings,
  usePlatformSkuMappings,
  useStores,
} from '../data/entityStore'
import { apiPut } from '../api/client'
import { notifyIfUserError, notifySuccess, notifyInfo } from '../utils/userNotify'
import { getFulfillmentWarehouses } from '../data/fulfillmentWarehouseConfig'
import { restoreTakealotDraftAttachments } from '../data/takealotDraftRestore'
import {
  filterOutboundSubmitAttachments,
  mergeTakealotGeneratedLines,
  shouldSkipTakealotSkuLabelIssue,
} from '../data/outboundTakealotLines'

const SHIP_WAREHOUSE_ID = 'jhb'
const DEFAULT_TAKEALOT_DEST_WAREHOUSE = 'jhb3'

const DOC_KIND_TO_FILE_TYPE: Record<string, TakealotAttachmentKind> = {
  '外箱标': TAKEALOT_ATTACHMENT_KINDS.outerLabel,
  'SKU 标签': TAKEALOT_ATTACHMENT_KINDS.skuLabel,
  '发货清单': TAKEALOT_ATTACHMENT_KINDS.deliveryList,
  '预约单': TAKEALOT_ATTACHMENT_KINDS.appointment,
  'TFS 面单': TAKEALOT_ATTACHMENT_KINDS.appointment,
}

const FILE_TYPE_TO_DOC_KIND: Record<TakealotAttachmentKind, TakealotDocKind> = {
  outerLabel: '外箱标',
  skuLabel: 'SKU 标签',
  deliveryList: '发货清单',
  appointment: '预约单',
}

interface LineItem {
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

interface TakealotValidationRow {
  barcode: string
  title?: string
  expectedQty: number
  observedQty: number
  cropCount: number
  resolution: PlatformBarcodeResolution
  issues: string[]
}

export default function Outbound() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const editId = searchParams.get('edit')
  const detailId = searchParams.get('detail')
  const isDetail = Boolean(detailId)
  const outboundOrders = useOutboundOrders()
  const editOrder = detailId
    ? outboundOrders.find(order => order.id === detailId)
    : editId ? outboundOrders.find(order => order.id === editId && order.status === 'draft') : undefined
  const [withdrawing, setWithdrawing] = useState(false)
  const [detailLoading, setDetailLoading] = useState(isDetail)
  const [detailError, setDetailError] = useState('')
  const [savingAction, setSavingAction] = useState<'draft' | 'submit' | null>(null)
  const saving = savingAction !== null
  const submissionInFlight = useRef(false)
  const [submissionUncertain, setSubmissionUncertain] = useState(false)
  const [submissionFeedback, setSubmissionFeedback] = useState('')
  const [pendingSubmission, setPendingSubmission] = useState<OutboundOrder | null>(null)
  const submissionIdentity = useRef<{ id: string; outboundNo: string } | null>(null)
  const { role, can } = useRole()
  const [takealotDestWarehouse, setTakealotDestWarehouse] = useState<string>(DEFAULT_TAKEALOT_DEST_WAREHOUSE)
  const [fulfillmentWarehouses] = useState(() => getFulfillmentWarehouses())
  const [platform, setPlatform] = useState<string>(PLATFORM_OPTIONS[0])
  const [outboundType, setOutboundType] = useState<string>('Takealot入仓')
  const [refNo, setRefNo] = useState('')
  const [sellerStoreName, setSellerStoreName] = useState('')
  const [takealotSellerId, setTakealotSellerId] = useState('')
  const [takealotBookingRef, setTakealotBookingRef] = useState('')
  const [tfsParcelCount, setTfsParcelCount] = useState<number | undefined>()
  const [recoveredTfsMeta, setRecoveredTfsMeta] = useState<{ courierReference?: string; parcelCount?: number } | null>(null)
  const [shipmentDueDate, setShipmentDueDate] = useState('')
  const [scheduledDeliveryDate, setScheduledDeliveryDate] = useState('')
  const [takealotParseHint, setTakealotParseHint] = useState('')
  const [takealotParsedDoc, setTakealotParsedDoc] = useState<TakealotParsedDoc | null>(null)
  const [takealotLabelResults, setTakealotLabelResults] = useState<Record<string, TakealotLabelPdfResult>>({})
  const [parseBusy, setParseBusy] = useState(false)
  const [parseErrors, setParseErrors] = useState<string[]>([])
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [remark, setRemark] = useState('')
  const [recipientName, setRecipientName] = useState('')
  const [recipientProvince, setRecipientProvince] = useState('')
  const [recipientCity, setRecipientCity] = useState('')
  const [recipientPostalCode, setRecipientPostalCode] = useState('')
  const [recipientPhone, setRecipientPhone] = useState('')
  const [recipientAddress1, setRecipientAddress1] = useState('')
  const [recipientAddress2, setRecipientAddress2] = useState('')
  const [recipientEmail, setRecipientEmail] = useState('')
  const [shipmentBindings, setShipmentBindings] = useState<PlatformSkuMapping[]>([])
  const [attachments, setAttachments] = useState<FileAttachment[]>([])
  const [lines, setLines] = useState<LineItem[]>([])
  const [dismissedTakealotSkus, setDismissedTakealotSkus] = useState<Set<string>>(() => new Set())
  const draftSavedSkusRef = useRef<Set<string> | null>(null)
  const [destRegion, setDestRegion] = useState('jhb')
  const [dispatchRuleId, setDispatchRuleId] = useState('')
  const [quickBindTarget, setQuickBindTarget] = useState<{ barcode: string; title?: string } | null>(null)
  const [skuPickerOpen, setSkuPickerOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const generalAttachmentRef = useRef<HTMLInputElement>(null)
  const takealotFileRefs = useRef<Record<string, HTMLInputElement | null>>({})
  const takealotParsedParts = useRef<Map<string, Partial<TakealotParsedDoc>[]>>(new Map())
  const destinationExplicitlySelected = useRef(false)
  const hydratedEditId = useRef<string | null>(null)
  const platformMappings = usePlatformSkuMappings()
  const stores = useStores()

  const { regionDispatchRules } = useFeeTemplates()
  const activeDispatchRules = useMemo(
    () => enabledDispatchRules(regionDispatchRules),
    [regionDispatchRules],
  )

  const isDropship = outboundType === '一件代发'
  const isTakealot = outboundType === 'Takealot入仓'
  const isTfs = outboundType === 'TFS快递'
  const hasTakealotDocuments = isTakealot || isTfs
  const documentItems = TAKEALOT_DOWNLOAD_ITEMS.map(item => isTfs && item.fileType === TAKEALOT_ATTACHMENT_KINDS.appointment
    ? { ...item, label: 'TFS 面单' } : item)
  const needsRecipient = isDropship || isTfs
  const scheduleFieldLabel = isTfs ? '最早送达日期' : isTakealot ? '预约送仓时间' : '预约发货时间'
  const takealotAttachmentKinds = useMemo(
    () => new Set(Object.values(TAKEALOT_ATTACHMENT_KINDS)),
    [],
  )
  const allProducts = useProducts()
  useInventoryItems()
  const catalogOnly = role === 'catalog'
  const pickerStockSource: StockSource | 'auto' = catalogOnly ? 'catalog' : 'auto'
  const { creditBalance } = useBilling()

  const effectiveDestRegion = isTakealot
    ? warehouseIdToRegion(takealotDestWarehouse)
    : destRegion

  const resolvedShippingMethod = useMemo(() => {
    if (isDetail && editOrder?.shippingMethod) return editOrder.shippingMethod
    if (isTfs) return '快递'
    if (isTakealot) {
      const rule = findDispatchRuleForRegion(regionDispatchRules, effectiveDestRegion)
      return rule?.shippingMethod ?? '卡派'
    }
    const rule = activeDispatchRules.find(r => r.id === dispatchRuleId)
    return rule?.shippingMethod ?? '卡派'
  }, [isDetail, editOrder?.shippingMethod, isTfs, isTakealot, effectiveDestRegion, regionDispatchRules, dispatchRuleId, activeDispatchRules])

  const customerId = isDetail ? editOrder?.customerId : getCustomerIdForRole(role)
  useEffect(() => {
    if (isDetail || !hasTakealotDocuments) return
    void getErpCatalog().then(catalog => mergeErpCatalogIntoState(catalog.items || []))
      .catch(error => notifyIfUserError(error, '读取货盘 SKU 失败'))
  }, [hasTakealotDocuments, isDetail, customerId])
  const effectiveTakealotSellerId = (takealotParsedDoc?.sellerId || takealotSellerId.trim()) || undefined
  const quickBindStore = useMemo(
    () => pickTakealotStoreForBinding(effectiveTakealotSellerId, customerId ?? undefined),
    [effectiveTakealotSellerId, customerId],
  )
  const priceTemplate = useMemo(
    () => getPriceTemplateForCustomer(customerId, effectiveDestRegion),
    [customerId, effectiveDestRegion, role],
  )

  const resolveLineSku = (input: string) => findProductByCode(input)?.internalSku || input.trim()

  const getShippableQty = (sku: string) => getOutboundShippableQty(sku, pickerStockSource, customerId ?? undefined)

  const getRemainingShippableQty = (sku: string, excludeLineId?: string) => {
    const normalized = resolveLineSku(sku)
    if (!normalized) return 0
    const reserved = lines
      .filter(line => line.id !== excludeLineId && resolveLineSku(line.sku) === normalized)
      .reduce((sum, line) => sum + Math.max(0, Number(line.qty) || 0), 0)
    return Math.max(0, getShippableQty(normalized) - reserved)
  }

  const updateLineQty = (lineId: string, rawQty: number) => {
    const qty = Math.max(1, Math.trunc(Number(rawQty) || 0))
    setLines(prev => prev.map(line => (line.id === lineId ? { ...line, qty } : line)))
  }

  useEffect(() => {
    if (!isDetail || !editOrder?.outboundNo || editOrder.status === 'draft') {
      setDetailLoading(false)
      return
    }
    let active = true
    setDetailLoading(true)
    setDetailError('')
    void fetchErpOutboundByNo(editOrder.outboundNo).then(order => {
      if (!active) return
      hydratedEditId.current = null
      applyErpOutboundToLocal(order)
    }).catch(error => {
      if (active) setDetailError(userFacingError(error instanceof Error ? error.message : String(error)))
    }).finally(() => { if (active) setDetailLoading(false) })
    return () => { active = false }
  }, [isDetail, editOrder?.outboundNo])

  useEffect(() => {
    if (!editOrder || hydratedEditId.current === editOrder.id) return
    hydratedEditId.current = editOrder.id
    setOutboundType(outboundTypeLabel(editOrder.type))
    setPlatform(editOrder.type === 'takealot' ? 'Takealot' : PLATFORM_OPTIONS[0])
    setRefNo(editOrder.refNo || '')
    setSellerStoreName(editOrder.sellerStoreName || '')
    setTakealotSellerId(editOrder.takealotSellerId || '')
    setTakealotBookingRef(editOrder.takealotBookingRef || '')
    setTfsParcelCount(editOrder.parcelCount)
    setShipmentDueDate(editOrder.shipmentDueDate || '')
    setScheduledDeliveryDate(editOrder.scheduledDeliveryDate || '')
    setRemark(editOrder.remark || '')
    setTakealotDestWarehouse(editOrder.takealotDestWarehouse || DEFAULT_TAKEALOT_DEST_WAREHOUSE)
    destinationExplicitlySelected.current = Boolean(editOrder.takealotDestWarehouse)
    setDestRegion(editOrder.destRegion || 'jhb')
    const savedDispatchRule = activeDispatchRules.find(rule => rule.code === editOrder.destRegion)
    if (savedDispatchRule) setDispatchRuleId(savedDispatchRule.id)
    setRecipientName(editOrder.recipient?.name || '')
    setRecipientProvince(editOrder.recipient?.province || '')
    setRecipientCity(editOrder.recipient?.city || '')
    setRecipientPostalCode(editOrder.recipient?.postalCode || '')
    setRecipientPhone(editOrder.recipient?.phone || '')
    setRecipientAddress1(editOrder.recipient?.address1 || '')
    setRecipientAddress2(editOrder.recipient?.address2 || '')
    setRecipientEmail(editOrder.recipient?.email || '')
    setShipmentBindings((editOrder.lineItems || []).flatMap(line => line.shipmentBarcodeBindings || []))
    setAttachments(editOrder.attachments || [])
    setDismissedTakealotSkus(new Set())
    draftSavedSkusRef.current = editOrder.lineItems?.length
      ? new Set(editOrder.lineItems.map(line => line.sku))
      : null
    setLines((editOrder.lineItems || []).map((line, index) => ({
      id: `${editOrder.id}-${index}`,
      sku: line.sku,
      name: line.name,
      qty: line.qty,
      declaredName: line.declaredName || '',
      declaredValue: line.declaredValue || 0,
      note: line.note || '',
      source: 'manual',
      needsRelabel: line.needsRelabel ?? editOrder.type !== 'dropship',
    })))
  }, [editOrder])

  useEffect(() => {
    if (isDetail || hasTakealotDocuments) return
    setTakealotParseHint('')
    setTakealotParsedDoc(null)
    setTfsParcelCount(undefined)
    setTakealotLabelResults({})
    setDismissedTakealotSkus(new Set())
    draftSavedSkusRef.current = null
    setParseErrors([])
    takealotParsedParts.current.clear()
    setAttachments(prev => prev.filter(attachment => {
      if (attachment.labelRole === 'sourceDocument' || attachment.labelRole === 'unitCrop') return false
      if (attachment.fileType && takealotAttachmentKinds.has(attachment.fileType as TakealotAttachmentKind)) {
        return false
      }
      return true
    }))
  }, [hasTakealotDocuments, takealotAttachmentKinds])

  useEffect(() => {
    if (isDetail || activeDispatchRules.length === 0) return
    if (!dispatchRuleId || !activeDispatchRules.some(r => r.id === dispatchRuleId)) {
      setDispatchRuleId(activeDispatchRules[0].id)
    }
  }, [activeDispatchRules, dispatchRuleId])

  useEffect(() => {
    if (isDetail || isTakealot) return
    const rule = activeDispatchRules.find(r => r.id === dispatchRuleId)
    if (rule) setDestRegion(rule.code)
  }, [dispatchRuleId, isTakealot, activeDispatchRules])

  const applyDispatchRule = (ruleId: string) => {
    const rule = activeDispatchRules.find(r => r.id === ruleId)
    if (!rule) return
    setDispatchRuleId(ruleId)
    setDestRegion(rule.code)
  }

  const resolveDimensions = (sku: string) => {
    const prod = findProductByCode(sku)
    if (!prod) return undefined
    return {
      lengthCm: prod.lengthCm,
      widthCm: prod.widthCm,
      heightCm: prod.heightCm,
      weightKg: prod.weightKg,
    }
  }

  const feeEstimate = useMemo(() => {
    if (isDetail && editOrder) return {
      lines: (editOrder.preDeductFees || []).map(line => ({ ...line, label: line.label || line.type, detail: line.detail || '' })),
      total: editOrder.preDeductTotal ?? 0,
      totalVolumeM3: editOrder.preDeductVolumeM3 ?? 0,
      totalWeightKg: editOrder.preDeductWeightKg ?? 0,
      destRegion: editOrder.destRegion || effectiveDestRegion,
      pickupOnly: editOrder.shippingMethod === '自提',
    }
    if (lines.length === 0) return null
    const stockLines = lines.map(l => ({ sku: l.sku, qty: l.qty }))
    return calculateOutboundPreDeduct(
      stockLines,
      resolvedShippingMethod,
      effectiveDestRegion,
      resolveDimensions,
      priceTemplate,
      regionDispatchRules,
    )
  }, [isDetail, editOrder, lines, resolvedShippingMethod, effectiveDestRegion, regionDispatchRules, priceTemplate])

  const goRecords = () => navigate('/outbound/records')

  const withdraw = async () => {
    if (!can('outbound:write') || !editOrder || editOrder.status !== 'locked' || detailLoading || detailError || withdrawing) return
    if (!(await pageConfirm({ title: '撤回出库单', message: '确认撤回这张待拣货出库单？撤回后将释放库存并退回预扣费用。', confirmLabel: '确认撤回', cancelLabel: '返回', danger: true }))) return
    setWithdrawing(true)
    try {
      const result = await cancelErpOutbound(editOrder.outboundNo, getCustomerCode(editOrder.customerId))
      applyErpOutboundToLocal(result)
      setDetailError('')
    } catch (error) {
      setDetailError(userFacingError(error instanceof Error ? error.message : String(error)))
      try { applyErpOutboundToLocal(await fetchErpOutboundByNo(editOrder.outboundNo)) } catch { /* Keep the withdrawal error visible. */ }
    } finally { setWithdrawing(false) }
  }

  const resetForm = () => {
    submissionIdentity.current = null
    setTakealotDestWarehouse(DEFAULT_TAKEALOT_DEST_WAREHOUSE)
    setPlatform(PLATFORM_OPTIONS[0])
    setOutboundType('Takealot入仓')
    setRefNo('')
    setSellerStoreName('')
    setTakealotSellerId('')
    setTakealotBookingRef('')
    setTfsParcelCount(undefined)
    setRecoveredTfsMeta(null)
    setShipmentDueDate('')
    setScheduledDeliveryDate('')
    setTakealotParseHint('')
    setTakealotParsedDoc(null)
    setTakealotLabelResults({})
    setDismissedTakealotSkus(new Set())
    draftSavedSkusRef.current = null
    setParseErrors([])
    setParseBusy(false)
    takealotParsedParts.current.clear()
    destinationExplicitlySelected.current = false
    setRemark('')
    setRecipientName('')
    setRecipientProvince('')
    setRecipientCity('')
    setRecipientPostalCode('')
    setRecipientPhone('')
    setRecipientAddress1('')
    setRecipientAddress2('')
    setRecipientEmail('')
    setShipmentBindings([])
    setAttachments([])
    setDismissedTakealotSkus(new Set())
    draftSavedSkusRef.current = null
    setLines([])
    setDestRegion('jhb')
    setDispatchRuleId(activeDispatchRules[0]?.id ?? '')
    setQuickBindTarget(null)
  }

  const applyTakealotParsed = (doc: TakealotParsedDoc, mode: 'fill' | 'replace' = 'fill') => {
    if (doc.poNumber) setRefNo(doc.poNumber)
    else if (mode === 'replace') setRefNo('')
    if (doc.appointmentDate) setScheduledDeliveryDate(doc.appointmentDate)
    else if (mode === 'replace') setScheduledDeliveryDate('')
    if (
      doc.warehouseCode
      && !(doc.warehouseConfidence === 'generic' && destinationExplicitlySelected.current)
    ) {
      const wh = doc.warehouseCode.toLowerCase()
      const exists = getFulfillmentWarehouses().some(w => w.id === wh)
      if (exists) setTakealotDestWarehouse(wh)
    }
    if (doc.sellerName) setSellerStoreName(doc.sellerName)
    else if (mode === 'replace') setSellerStoreName('')
    if (doc.sellerId) setTakealotSellerId(doc.sellerId)
    else if (mode === 'replace') setTakealotSellerId('')
    const refCode = doc.bookingRef || doc.courierReference
    if (refCode) setTakealotBookingRef(refCode)
    else if (mode === 'replace') setTakealotBookingRef('')
    if (doc.parcelCount) setTfsParcelCount(doc.parcelCount)
    else if (mode === 'replace') setTfsParcelCount(undefined)
    if (doc.shipmentDate) setShipmentDueDate(doc.shipmentDate)
    else if (mode === 'replace') setShipmentDueDate('')
    if (isTfs || doc.courierReference) {
      setPlatform('Takealot')
      if (doc.earliestDeliveryDate) setScheduledDeliveryDate(doc.earliestDeliveryDate)
      if (doc.warehouseCode) {
        const region = warehouseIdToRegion(doc.warehouseCode)
        setDestRegion(region)
        const rule = activeDispatchRules.find(rule => rule.code === region)
        if (rule) setDispatchRuleId(rule.id)
      }
      if (doc.recipient) {
        setRecipientName(doc.recipient.name || '')
        setRecipientCity(doc.recipient.city || '')
        setRecipientProvince(doc.recipient.province || '')
        setRecipientPostalCode(doc.recipient.postalCode || '')
        setRecipientAddress1(doc.recipient.address1 || '')
        setRecipientEmail(doc.recipient.email || '')
        setRecipientPhone(doc.recipient.phone || '')
      }
    }
    setTakealotParseHint(describeTakealotParsed(doc))
    setTakealotParsedDoc(doc)
  }

  const labelCrops = useMemo(
    () => Object.values(takealotLabelResults).flatMap(result => result.crops),
    [takealotLabelResults],
  )

  useEffect(() => {
    if (isDetail || !editOrder || !hasTakealotDocuments) {
      setParseBusy(false)
      return
    }
    let cancelled = false
    setParseBusy(true)
    setParseErrors([])
    void restoreTakealotDraftAttachments(editOrder.attachments || [], {
      extractText: extractPdfTextFromFile,
      extractModel: extractPdfTextModelFromFile,
      parseLabels: parseTakealotProductLabelPdf,
    }).then(result => {
      if (cancelled) return
      takealotParsedParts.current = result.parts
      setTakealotParsedDoc(result.parsed)
      setTakealotParseHint(result.parsed ? describeTakealotParsed(result.parsed) : '')
      setTakealotLabelResults(result.labelResults)
      setParseErrors(result.errors)
      setAttachments(result.attachments)
      if (isTfs && result.parsed) applyTakealotParsed(result.parsed)
    }).catch(error => {
      if (!cancelled) setParseErrors([userFacingError(`草稿文件校验失败：${error instanceof Error ? error.message : String(error)}`)])
    }).finally(() => {
      if (!cancelled) setParseBusy(false)
    })
    return () => { cancelled = true }
    // Restoring once per draft avoids overwriting subsequent edits or reuploads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editOrder?.id, hasTakealotDocuments])

  useEffect(() => {
    setRecoveredTfsMeta(null)
    if (!isDetail || !isTfs || !editOrder) return
    if (editOrder.takealotBookingRef && editOrder.parcelCount) return
    const tfsAtt = (editOrder.attachments || []).find(att =>
      att.labelRole !== 'unitCrop'
      && (
        att.fileType === TAKEALOT_ATTACHMENT_KINDS.appointment
        || att.kind === TAKEALOT_ATTACHMENT_KINDS.appointment
        || /courier|stickers/i.test(att.fileName)
      ),
    )
    if (!tfsAtt) return
    const fromName = parseTakealotFilename(tfsAtt.fileName)
    if (fromName.courierReference) {
      setRecoveredTfsMeta({ courierReference: fromName.courierReference })
    }
    if (!tfsAtt.url) return
    let cancelled = false
    void (async () => {
      try {
        const response = await fetch(tfsAtt.url)
        if (!response.ok || cancelled) return
        const blob = await response.blob()
        if (cancelled) return
        const file = new File([blob], tfsAtt.fileName, { type: blob.type })
        const text = /\.pdf$/i.test(file.name) ? await extractPdfTextFromFile(file) : await file.text()
        if (cancelled || !text.trim()) return
        const parsed = parseTakealotDocumentText(text, 'TFS 面单')
        const courierReference = parsed.courierReference || fromName.courierReference
        const parcelCount = parsed.parcelCount
        if (courierReference || parcelCount) {
          setRecoveredTfsMeta({ courierReference, parcelCount })
        }
      } catch {
        // Keep filename fallback or persisted values if attachment binary cannot be read.
      }
    })()
    return () => { cancelled = true }
  }, [isDetail, isTfs, editOrder?.id, editOrder?.takealotBookingRef, editOrder?.parcelCount, editOrder?.attachments])

  const takealotValidationRows = useMemo<TakealotValidationRow[]>(() => {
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
        mappings: [...platformMappings.filter(m => !shipmentBindings.some(local => local.platformBarcode === m.platformBarcode)), ...shipmentBindings],
        customerId: customerId ?? undefined,
        sellerId: effectiveTakealotSellerId,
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
  }, [takealotParsedDoc, labelCrops, platformMappings, shipmentBindings, allProducts, customerId, effectiveTakealotSellerId])

  useEffect(() => {
    if (isDetail) return
    if (!takealotParsedDoc) {
      setDismissedTakealotSkus(prev => (prev.size ? new Set() : prev))
      setLines(previous => {
        if (!previous.some(line => line.source === 'takealot')) return previous
        return previous.filter(line => line.source !== 'takealot')
      })
      return
    }
    const grouped = new Map<string, LineItem>()
    for (const row of takealotValidationRows) {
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
        needsRelabel: true,
      })
    }
    const mapped = [...grouped.values()]
    let effectiveDismissed = dismissedTakealotSkus
    if (draftSavedSkusRef.current && mapped.length > 0) {
      const savedSkus = draftSavedSkusRef.current
      draftSavedSkusRef.current = null
      const missingInDraft = mapped.map(line => line.sku).filter(sku => !savedSkus.has(sku))
      if (missingInDraft.length > 0) {
        effectiveDismissed = new Set([...dismissedTakealotSkus, ...missingInDraft])
        setDismissedTakealotSkus(effectiveDismissed)
      }
    }
    setLines(previous => mergeTakealotGeneratedLines(previous, mapped, effectiveDismissed))
  }, [isDetail, takealotParsedDoc, takealotValidationRows, dismissedTakealotSkus])

  useEffect(() => {
    if (isDetail) return
    const skuByBarcode = new Map<string, string>()
    for (const row of takealotValidationRows) {
      if (row.resolution.status === 'resolved') {
        skuByBarcode.set(row.barcode, row.resolution.product.internalSku)
      }
    }
    setAttachments(previous => {
      let changed = false
      const next = previous.map(attachment => {
        if (attachment.labelRole !== 'unitCrop' || !attachment.platformBarcode) return attachment
        const sku = skuByBarcode.get(attachment.platformBarcode)
        if (attachment.sku === sku) return attachment
        changed = true
        return { ...attachment, sku }
      })
      return changed ? next : previous
    })
  }, [takealotValidationRows])

  const sourceAttachmentTypes = useMemo(
    () => new Set(
      attachments
        .filter(attachment => attachment.labelRole === 'sourceDocument')
        .map(attachment => attachment.fileType),
    ),
    [attachments],
  )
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
      displaySkuForLine: sku => displaySku(sku, customerId),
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
  const missingSkuLabelDoc = skuLabelRequired && !sourceAttachmentTypes.has(TAKEALOT_ATTACHMENT_KINDS.skuLabel)
  const labelBlockingStates = Object.values(takealotLabelResults)
    .flatMap(result => result.blockingStates)
  const parsedParts = [...takealotParsedParts.current.values()].flat()
  const identityConflicts = takealotParseConflicts(parsedParts)
  const expectedTotal = takealotValidationRows.reduce((sum, row) => sum + row.expectedQty, 0)
  const observedTotal = takealotValidationRows.reduce((sum, row) => sum + row.observedQty, 0)
  const takealotWarnings = [
    ...(takealotParsedDoc ? takealotParseWarnings(takealotParsedDoc) : []),
    ...(missingSkuLabelDoc ? ['尚未上传 SKU 标签，未匹配到标签的 SKU 将无标签出库'] : []),
    ...(skuLabelRequired ? labelBlockingStates.map(state => state.message) : []),
    ...takealotValidationRows.flatMap(row => rowDisplayIssues(row).map(issue => `${row.barcode}：${issue}（未匹配将无标签）`)),
    ...(takealotParsedDoc?.totalUnits != null && takealotParsedDoc.totalUnits !== expectedTotal
      ? [`预约单总件数 ${takealotParsedDoc.totalUnits} 与清单 ${expectedTotal} 不一致`]
      : []),
  ].filter((message, index, list) => list.indexOf(message) === index)
  const takealotValidationBlockers = [
    ...missingTakealotDocs.map(label => `缺少${label}`),
    ...parseErrors,
    ...identityConflicts,
    ...(takealotParsedDoc ? takealotMissingFields(takealotParsedDoc, isTfs ? 'tfs' : 'takealot').map(field => `缺少${field}`) : ['尚未解析 Takealot 文件']),
  ].filter((message, index, list) => list.indexOf(message) === index)

  const onPickGeneralAttachments = async (files: FileList | null) => {
    if (!files?.length) return
    const next: FileAttachment[] = []
    for (const file of Array.from(files)) {
      next.push(await fileToAttachment(file, 'outbound_doc'))
    }
    setAttachments(prev => [...prev, ...next])
  }

  const removeGeneralAttachment = (fileName: string) => {
    setAttachments(prev => prev.filter(attachment => attachment.fileName !== fileName))
  }

  const removeTakealotSourceFile = (fileType: TakealotAttachmentKind, fileName: string) => {
    for (const key of [...takealotParsedParts.current.keys()]) {
      if (key === `${fileType}:${fileName}` || key.startsWith(`${fileType}:`)) {
        takealotParsedParts.current.delete(key)
      }
    }
    setAttachments(prev => prev.filter(attachment => {
      if (attachment.fileType !== fileType) return true
      if (attachment.labelRole === 'sourceDocument') return attachment.fileName !== fileName
      if (attachment.labelRole === 'unitCrop') {
        return Boolean(attachment.localStorageRef) && attachment.localStorageRef !== fileName
      }
      return attachment.fileName !== fileName
    }))
    if (fileType === TAKEALOT_ATTACHMENT_KINDS.deliveryList) {
      setDismissedTakealotSkus(new Set())
      draftSavedSkusRef.current = null
    }
    if (fileType === TAKEALOT_ATTACHMENT_KINDS.skuLabel) {
      setTakealotLabelResults(previous => {
        if (!(fileName in previous) && Object.keys(previous).length === 0) return previous
        const next = { ...previous }
        delete next[fileName]
        return next
      })
    }
    const remaining = [...takealotParsedParts.current.values()].flat()
    if (!remaining.length) {
      setTakealotParsedDoc(null)
      setTakealotParseHint('')
      setParseErrors([])
      return
    }
    applyTakealotParsed(mergeTakealotParsed(...remaining), 'replace')
    setParseErrors([])
  }

  const onPickAttachment = async (
    files: FileList | null,
    kind: TakealotAttachmentKind | 'auto',
  ) => {
    if (!files?.length || parseBusy) return
    const selected = Array.from(files)
    if (kind !== 'auto' && selected.length > 1) {
      setParseErrors(['分类上传时请选择一个文件；批量上传请使用上方自动识别入口。'])
      return
    }
    setParseBusy(true)
    setParseErrors([])
    const next: FileAttachment[] = []
    const errors: string[] = []
    const partsByFile = new Map<string, Partial<TakealotParsedDoc>[]>()
    const uploadedTypes = new Set<TakealotAttachmentKind>()
    const nextLabelResults = { ...takealotLabelResults }
    const generatedLabelResults: Record<string, TakealotLabelPdfResult> = {}
    try {
      for (const file of selected) {
        const fromName = parseTakealotFilename(file.name)
        let text = ''
        let pdfModel: TakealotPdfTextModel | undefined
        if (file.name.toLowerCase().endsWith('.pdf')) {
          try {
            pdfModel = await extractPdfTextModelFromFile(file)
            text = pdfModel.text
          } catch (error) {
            if (kind !== TAKEALOT_ATTACHMENT_KINDS.skuLabel) {
              errors.push(`${file.name}：PDF 文本读取失败，已尝试按文件名识别`)
            }
          }
        } else if (file.type.startsWith('text/') || /\.(txt|csv)$/i.test(file.name)) {
          text = await file.text()
        }
        const inferredKind = detectTakealotDocKind(file.name, text)
        const detectedKind = (
          kind === 'auto' || inferredKind === 'TFS 面单'
            ? inferredKind
            : kind === TAKEALOT_ATTACHMENT_KINDS.deliveryList && inferredKind === 'SKU 标签'
              ? inferredKind
              : FILE_TYPE_TO_DOC_KIND[kind]
        ) as TakealotDocKind
        const fileType = DOC_KIND_TO_FILE_TYPE[detectedKind]
        if (!fileType) {
          errors.push(`${file.name}：无法确定 Takealot 文件类型`)
          continue
        }
        if (uploadedTypes.has(fileType)) {
          setParseErrors(['同一批文件中每种类型只需一份，请移除重复文件后再上传。'])
          return
        }
        uploadedTypes.add(fileType)
        const sourceAttachment = await fileToAttachment(file, fileType)
        next.push({
          ...sourceAttachment,
          kind: fileType,
          fileType,
          labelRole: 'sourceDocument',
        })
        let fromText: Partial<TakealotParsedDoc> = { sources: [], lineItems: [] }
        if (text.trim()) {
          fromText = pdfModel ? parseTakealotDocumentModel(pdfModel, detectedKind) : parseTakealotDocumentText(text, detectedKind)
        } else if (
          file.name.toLowerCase().endsWith('.pdf')
          && fileType !== TAKEALOT_ATTACHMENT_KINDS.skuLabel
        ) {
          errors.push(`${file.name}：未提取到文字，扫描版 PDF 只能识别文件名`)
        }

        const fileParts: Partial<TakealotParsedDoc>[] = [fromName, fromText]
        if (
          fileType === TAKEALOT_ATTACHMENT_KINDS.skuLabel
          && file.name.toLowerCase().endsWith('.pdf')
        ) {
          try {
            const result = await parseTakealotProductLabelPdf(file)
            generatedLabelResults[file.name] = result
            const counts = new Map<string, { qty: number; title?: string }>()
            for (const crop of result.crops) {
              const current = counts.get(crop.barcode)
              counts.set(crop.barcode, {
                qty: (current?.qty || 0) + 1,
                title: current?.title || crop.title,
              })
              next.push({
                kind: TAKEALOT_ATTACHMENT_KINDS.skuLabel,
                fileType: TAKEALOT_ATTACHMENT_KINDS.skuLabel,
                fileName: crop.fileName,
                url: crop.dataUrl,
                uploadedAt: sourceAttachment.uploadedAt,
                platformBarcode: crop.barcode,
                unitIndex: crop.unitIndex,
                sourcePage: crop.page,
                sourceRow: crop.row + 1,
                sourceColumn: crop.column + 1,
                labelRole: 'unitCrop',
                localStorageRef: file.name,
              })
            }
            fileParts.push({
              sources: [`labels:${file.name}`],
              lineItems: [...counts.entries()].map(([barcode, value]) => ({
                sku: barcode,
                barcode,
                qty: value.qty,
                observedLabelCount: value.qty,
                productTitle: value.title,
              })),
            })
          } catch (error) {
            errors.push(userFacingError(`${file.name}：SKU 标签裁切失败：${error instanceof Error ? error.message : String(error)}`))
          }
        }
        partsByFile.set(`${fileType}:${file.name}`, fileParts)
      }
      if (!partsByFile.size) {
        setParseErrors(errors.length ? errors : [`${selected[0].name}：无法识别，已拒绝上传`])
        return
      }

      const incomingParts = [...partsByFile.values()].flat()
      const intraMismatches = takealotIdentityConflicts(incomingParts)
      if (intraMismatches.length) {
        setParseErrors([
          `${selected[0].name} 已拒绝上传：文件内字段不一致。${intraMismatches.join('；')}`,
        ])
        return
      }
      const existingParts = [...takealotParsedParts.current.entries()]
        .filter(([key]) => !uploadedTypes.has(key.split(':')[0] as TakealotAttachmentKind))
        .flatMap(([, parts]) => parts)
      const crossMismatches = takealotIdentityConflicts([...existingParts, ...incomingParts])
      if (crossMismatches.length) {
        setParseErrors([
          `${selected[0].name} 已拒绝上传：与已上传文件字段不一致。${crossMismatches.join('；')}`,
        ])
        return
      }

      if (incomingParts.some(part => part.courierReference)) {
        setOutboundType('TFS快递')
      } else if (!isTfs && (kind === 'auto' || TAKEALOT_DOWNLOAD_ITEMS.some(item => item.fileType === kind))) {
        setOutboundType('Takealot入仓')
      }

      for (const fileType of uploadedTypes) {
        for (const key of takealotParsedParts.current.keys()) {
          if (key.startsWith(`${fileType}:`)) takealotParsedParts.current.delete(key)
        }
        if (fileType === TAKEALOT_ATTACHMENT_KINDS.deliveryList) {
      setDismissedTakealotSkus(new Set())
      draftSavedSkusRef.current = null
    }
    if (fileType === TAKEALOT_ATTACHMENT_KINDS.skuLabel) {
          for (const name of Object.keys(nextLabelResults)) delete nextLabelResults[name]
        }
      }
      for (const [key, parts] of partsByFile) {
        takealotParsedParts.current.set(key, parts)
      }
      Object.assign(nextLabelResults, generatedLabelResults)

      const merged = mergeTakealotParsed(...[...takealotParsedParts.current.values()].flat())
      let bindHint = ''
      if (
        can('platform:write')
        && customerId
        && merged.lineItems.some(item => item.barcode && item.sku)
      ) {
        const bindResult = applyTakealotShippingNoteBindings({
          items: merged.lineItems,
          mappings: platformMappings,
          products: allProducts,
          customerId,
          sellerId: merged.sellerId || takealotSellerId.trim() || undefined,
          store: pickTakealotStoreForBinding(
            merged.sellerId || takealotSellerId.trim() || undefined,
            customerId,
          ),
          stockSource: catalogOnly ? 'catalog' : 'owned',
          now: todayDateInput(),
        })
        const changed = bindResult.mappings.filter(m => !platformMappings.some(old => old === m))
        const local = changed.filter(m => m.stockSource === 'owned')
        if (local.length) setShipmentBindings(prev => [...prev.filter(m => !local.some(n => n.platformBarcode === m.platformBarcode)), ...local])
        const permanent = bindResult.mappings.filter(m => !local.includes(m))
        for (const old of platformMappings) if (local.some(m => m.id === old.id)) permanent.push(old)
        if (changed.some(m => m.stockSource === 'catalog')) {
          setPlatformSkuMappings(permanent)
          try {
            await apiPut('/platform-sku-mappings', permanent)
            bindHint = `已自动绑定 ${bindResult.bound.length} 个 990→SKU`
          } catch (error) {
            setPlatformSkuMappings(platformMappings)
            errors.push(userFacingError(`自动绑定 990 条码失败：${error instanceof Error ? error.message : String(error)}`))
          }
        }
        if (bindResult.unmatchedSkus.length) {
          const preview = bindResult.unmatchedSkus.slice(0, 8).join('、')
          bindHint = [
            bindHint,
            `未找到客户商品 ${bindResult.unmatchedSkus.length} 个：${preview}`,
          ].filter(Boolean).join(' · ')
        }
      }
      if (uploadedTypes.has(TAKEALOT_ATTACHMENT_KINDS.deliveryList)) {
        setDismissedTakealotSkus(new Set())
        draftSavedSkusRef.current = null
      }
      applyTakealotParsed(merged)
      if (bindHint) {
        setTakealotParseHint(`${describeTakealotParsed(merged)} · ${bindHint}`)
      }
      setAttachments(prev => [
        ...prev.filter(existing =>
          !uploadedTypes.has(existing.fileType as TakealotAttachmentKind)
          && !next.some(item => item.fileName === existing.fileName)),
        ...next,
      ])
      setTakealotLabelResults(nextLabelResults)
      setParseErrors(errors)
    } finally {
      setParseBusy(false)
    }
  }

  const quickBindEditing = useMemo(() => {
    if (!quickBindTarget) return null
    const sellerStoreIds = new Set(
      findTakealotStoresForSeller(effectiveTakealotSellerId, customerId ?? undefined)
        .map(store => store.id),
    )
    const local = shipmentBindings.find(m => m.platformBarcode === quickBindTarget.barcode)
    if (local) return local
    const matches = platformMappings.filter(mapping =>
      mapping.platform === 'Takealot'
      && mapping.platformBarcode === quickBindTarget.barcode
      && mappingBelongsToCustomer(mapping, customerId)
      && (
        !effectiveTakealotSellerId
        || mapping.sellerId === effectiveTakealotSellerId
        || (!mapping.sellerId && sellerStoreIds.has(mapping.storeId))
      ))
    return matches.length === 1 ? matches[0] : null
  }, [quickBindTarget, platformMappings, shipmentBindings, customerId, effectiveTakealotSellerId])

  const openQuickBind = (row: TakealotValidationRow) => {
    if (!can('platform:write')) {
      const query = new URLSearchParams({
        barcode: row.barcode,
        title: row.title || '',
      })
      window.open(`/codes?${query.toString()}`, '_blank', 'noopener,noreferrer')
      return
    }
    setQuickBindTarget({ barcode: row.barcode, title: row.title })
  }

  const saveQuickBinding = async (
    form: BindingFormState,
    previous: PlatformSkuMapping | null,
  ) => {
    const validLines = form.lines.filter(line => line.internalSku)
    const source = bindingStockSource(validLines, allProducts, form.stockSource)
    if (!form.platformBarcode.trim() || validLines.length !== 1) {
      pageNotice('快速绑定需要填写 990 条码并且只选择一个仓库 SKU')
      return
    }
    const store = stores.find(item => item.id === form.storeId) ?? quickBindStore
    const bindingSellerId = effectiveTakealotSellerId || store?.sellerId
    const before = platformMappings
    const now = todayDateInput()
    const mappingBase = previous && !platformMappings.some(m => m.id === previous.id) ? [...platformMappings, previous] : platformMappings
    const next = previous
      ? mappingBase.map(mapping => mapping.id === previous.id ? {
          ...mapping,
          customerId: customerId ?? mapping.customerId,
          sellerId: bindingSellerId || mapping.sellerId,
          platform: form.platform,
          storeId: form.storeId,
          storeName: store?.name || mapping.storeName,
          platformSkuId: form.platformSkuId || previous.platformSkuId,
          platformBarcode: form.platformBarcode.trim(),
          platformTitle: form.platformTitle.trim(),
          lines: validLines,
          stockSource: source,
          status: source !== 'catalog' && previous.hasInventory && previous.status === 'active'
            ? 'pending_review' as const
            : 'active' as const,
          syncSource: 'manual' as const,
          version: previous.version + 1,
          updatedAt: now,
        } : mapping)
      : [...platformMappings, {
          id: `pb-${crypto.randomUUID()}`,
          customerId: customerId ?? undefined,
          sellerId: bindingSellerId,
          platform: form.platform,
          storeId: form.storeId,
          storeName: store?.name || '—',
          platformSkuId: form.platformSkuId || undefined,
          platformBarcode: form.platformBarcode.trim(),
          platformTitle: form.platformTitle.trim(),
          lines: validLines,
          status: 'active' as const,
          stockSource: source,
          syncSource: 'manual' as const,
          version: 1,
          hasInventory: false,
          updatedAt: now,
        }]
    if (source === 'owned') {
      const mapping = next.find(m => m.platformBarcode === form.platformBarcode.trim() && m.lines === validLines)
      if (mapping) setShipmentBindings(prev => [...prev.filter(m => m.platformBarcode !== mapping.platformBarcode), { ...mapping, status: 'active' }])
      setDismissedTakealotSkus(prev => {
        if (!prev.size) return prev
        const updated = new Set(prev)
        for (const l of validLines) updated.delete(l.internalSku)
        return updated
      })
      setQuickBindTarget(null)
      return
    }
    setPlatformSkuMappings(next)
    try {
      await apiPut('/platform-sku-mappings', next)
      setDismissedTakealotSkus(prev => {
        if (!prev.size) return prev
        const updated = new Set(prev)
        for (const l of validLines) updated.delete(l.internalSku)
        return updated
      })
      setQuickBindTarget(null)
    } catch (error) {
      setPlatformSkuMappings(before)
      pageNotice(userFacingError(displaySkuText(`绑定保存失败：${error instanceof Error ? error.message : String(error)}`)))
    }
  }

  const executeSubmission = async (order: OutboundOrder, asDraft: boolean) => {
    if (submissionInFlight.current || submissionUncertain) return
    submissionInFlight.current = true
    setSavingAction(asDraft ? 'draft' : 'submit')
    setSubmissionFeedback('')
    try {
      if (asDraft) {
        await addOutboundOrderOrThrow(order)
        notifySuccess(`草稿已保存：${order.outboundNo}`)
      } else {
        const result = await submitOutboundWorkflow(order)
        if (!result.ok) {
          setSubmissionUncertain(Boolean(result.uncertain))
          setSubmissionFeedback(displaySkuText(result.error))
          setPendingSubmission(null)
          return
        }
        const refreshed = await Promise.allSettled([
          refreshInventoryFromErp(order.customerId!, getCustomerCode(order.customerId)),
          refreshBillingFromErp(getCustomerCode(order.customerId)),
        ])
        const warning = result.warning || (refreshed.some(item => item.status === 'rejected')
          ? `出库单 ${order.outboundNo} 已提交 ERP，但库存或账单刷新未完成。请返回记录核对，请勿重复提交。` : '')
        if (warning) notifyInfo(warning)
        else notifySuccess(`出库单 ${order.outboundNo} 已提交，库存已锁定`)
      }
      setPendingSubmission(null)
      resetForm()
      goRecords()
    } catch (error) {
      setSubmissionFeedback(userFacingError(displaySkuText(`保存失败，请刷新出库记录核对：${error instanceof Error ? error.message : String(error)}`)))
      setPendingSubmission(null)
    } finally {
      submissionInFlight.current = false
      setSavingAction(null)
    }
  }

  const handleSubmit = async (asDraft = false) => {
    if (isDetail || submissionInFlight.current || submissionUncertain || pendingSubmission) return
    setSubmissionFeedback('')
    if (parseBusy) {
      setSubmissionFeedback('正在校验已上传文件，请稍候')
      return
    }
    const submitCustomerId = getCustomerIdForRole(role) || editOrder?.customerId
    if (!submitCustomerId || getCustomerCode(submitCustomerId) === '—') {
      setSubmissionFeedback('当前发货预约未绑定客户，请进入对应客户账号后再填写')
      return
    }
    const type: OutboundType = outboundTypeFromLabel(outboundType)
    const stockLines = lines.length > 0
      ? lines.map(l => ({ sku: resolveLineSku(l.sku) || l.sku, qty: l.qty }))
      : []
    const lineSources = new Set(
      stockLines.map(line => resolveOutboundStockSource(
        line.sku,
        submitCustomerId,
        catalogOnly ? 'catalog' : undefined,
      )),
    )
    if (!asDraft && lineSources.size > 1) {
      setSubmissionFeedback('同一出库单不能混发自有库存与货盘库存，请分开下单')
      return
    }
    const stockSource: StockSource = lineSources.size === 1
      ? [...lineSources][0]
      : (catalogOnly ? 'catalog' : 'owned')
    const source: ShipmentSource = stockSource === 'catalog' ? 'catalog_dist' : 'platform_order'
    const totalQty = lines.reduce((s, l) => s + l.qty, 0)
    const destination = isTakealot
      ? warehouseLabel(takealotDestWarehouse)
      : [recipientAddress1.trim(), recipientCity.trim(), recipientProvince.trim(), recipientPostalCode.trim()]
          .filter(Boolean)
          .join(', ')

    if (!asDraft && hasTakealotDocuments && takealotValidationBlockers.length > 0) {
      setSubmissionFeedback(
        `Takealot 文件校验未通过：\n${takealotValidationBlockers.slice(0, 10).join('\n')}${takealotValidationBlockers.length > 10 ? `\n…另有 ${takealotValidationBlockers.length - 10} 项` : ''}`,
      )
      return
    }
    if (!asDraft && stockLines.length === 0) {
      setSubmissionFeedback('请先添加出库货品')
      return
    }
    if (!asDraft && stockLines.some(line => !line.sku.trim() || !Number.isSafeInteger(line.qty) || line.qty <= 0)) {
      setSubmissionFeedback('请检查货品 SKU，出库数量必须为正整数')
      return
    }
    if (!asDraft && !scheduledDeliveryDate) {
      setSubmissionFeedback(`请填写${scheduleFieldLabel}`)
      return
    }
    if (
      !asDraft &&
      needsRecipient &&
      (!recipientName.trim() ||
        !recipientCity.trim() ||
        !recipientPostalCode.trim() ||
        !recipientPhone.trim() ||
        !recipientAddress1.trim())
    ) {
      setSubmissionFeedback('请完整填写收件人姓名、城市、邮编、电话和地址1')
      return
    }

    const identity = editOrder ? { id: editOrder.id, outboundNo: editOrder.outboundNo }
      : submissionIdentity.current || { id: `ob-${crypto.randomUUID()}`, outboundNo: nextOutboundNo(getCustomerCode(submitCustomerId)) }
    submissionIdentity.current = identity
    const outboundNo = identity.outboundNo
    const submitPriceTemplate = getPriceTemplateForCustomer(submitCustomerId, effectiveDestRegion)
    const feeResult = asDraft
      ? { lines: [], total: 0, totalVolumeM3: 0, totalWeightKg: 0 }
      : calculateOutboundPreDeduct(
          stockLines,
          resolvedShippingMethod,
          effectiveDestRegion,
          resolveDimensions,
          submitPriceTemplate,
          regionDispatchRules,
        )

    const submitAttachments = asDraft
      ? attachments
      : filterOutboundSubmitAttachments(attachments, lines, hasTakealotDocuments)
    const localOrder: OutboundOrder = {
      id: identity.id,
      customerId: submitCustomerId,
      outboundNo,
      source,
      stockSource,
      refNo: refNo.trim() || undefined,
      type,
      warehouse: SHIP_WAREHOUSE_ID,
      items: lines.length,
      totalQty,
      status: asDraft ? 'draft' : 'pending',
      destination: destination || '待完善',
      recipient: needsRecipient ? {
        name: recipientName.trim(),
        province: recipientProvince.trim() || undefined,
        city: recipientCity.trim(),
        postalCode: recipientPostalCode.trim(),
        phone: recipientPhone.trim(),
        address1: recipientAddress1.trim(),
        address2: recipientAddress2.trim() || undefined,
        email: recipientEmail.trim() || undefined,
      } : undefined,
      createdAt: editOrder?.createdAt || todayDateInput(),
      shippingMethod: resolvedShippingMethod,
      preDeductFees: feeResult.lines.map(f => ({ type: f.type, amount: f.amount, label: f.label, detail: f.detail })),
      destRegion: effectiveDestRegion,
      priceTemplateId: submitPriceTemplate.id,
      priceTemplateName: submitPriceTemplate.name,
      preDeductTotal: feeResult.total,
      preDeductVolumeM3: feeResult.totalVolumeM3,
      preDeductWeightKg: feeResult.totalWeightKg,
      settlementStatus: feeResult.total > 0 ? 'pending' as const : undefined,
      scheduledDeliveryDate,
      sellerStoreName: sellerStoreName.trim() || undefined,
      takealotDestWarehouse,
      takealotSellerId: takealotSellerId.trim() || undefined,
      takealotBookingRef: (takealotBookingRef.trim() || takealotParsedDoc?.courierReference || '').trim() || undefined,
      parcelCount: tfsParcelCount ?? takealotParsedDoc?.parcelCount ?? undefined,
      shipmentDueDate: shipmentDueDate || undefined,
      takealotLabelValidation: hasTakealotDocuments ? {
        expectedQty: expectedTotal,
        observedQty: observedTotal,
        cropCount: labelCrops.length,
        blockingCount: takealotValidationBlockers.length,
      } : undefined,
      remark: remark.trim() || undefined,
      lineItems: lines.map(l => ({
        shipmentBarcodeBindings: shipmentBindings.filter(m => m.lines.some(line => line.internalSku === l.sku)),
        sku: l.sku,
        name: l.name,
        qty: l.qty,
        declaredName: l.declaredName || undefined,
        declaredValue: l.declaredValue || undefined,
        note: l.note || undefined,
        needsRelabel: hasTakealotDocuments ? l.needsRelabel : false,
      })),
      attachments: submitAttachments.length ? submitAttachments : undefined,
    }

    if (asDraft) await executeSubmission(localOrder, true)
    else setPendingSubmission(localOrder)
  }

  const removeLine = (line: LineItem) => {
    setDismissedTakealotSkus(prev => {
      const next = new Set(prev)
      next.add(line.sku)
      return next
    })
    setLines(prev => prev.filter(item => item.id !== line.id))
  }

  const clearLines = () => {
    setDismissedTakealotSkus(prev => {
      const next = new Set(prev)
      for (const item of lines) next.add(item.sku)
      for (const row of takealotValidationRows) {
        if (row.resolution.status === 'resolved') next.add(row.resolution.product.internalSku)
      }
      return next
    })
    setLines([])
  }

  const applySkuPickerLines = (rows: OutboundSkuPickerConfirmRow[]) => {
    const nextSkus = new Set(rows.map(row => row.sku))
    setDismissedTakealotSkus(prev => {
      const next = new Set(prev)
      for (const item of lines) {
        if (!nextSkus.has(item.sku)) next.add(item.sku)
      }
      for (const sku of nextSkus) next.delete(sku)
      return next
    })
    setLines(rows.map((row, index) => ({
      id: row.existingId || `${Date.now()}-${index}`,
      sku: row.sku,
      name: row.name,
      qty: row.qty,
      declaredName: row.declaredName,
      declaredValue: row.declaredValue,
      note: row.note,
      source: row.source ?? 'manual',
      needsRelabel: row.needsRelabel ?? hasTakealotDocuments,
    })))
  }

  const handleBatchUploadLines = async () => {
    try {
      const result = await importCsvFile(OUTBOUND_LINE_COLUMNS, parseOutboundLines)
      await reportLineImportResult(result, () => {
        const uploadedSkus = result.data.map(row => resolveLineSku(row.sku))
        setDismissedTakealotSkus(prev => {
          if (!prev.size) return prev
          const next = new Set(prev)
          for (const sku of uploadedSkus) next.delete(sku)
          return next
        })
        setLines(prev => [...prev, ...result.data.map(row => ({
          ...row,
          sku: resolveLineSku(row.sku),
          declaredName: row.declaredName ?? row.name,
          declaredValue: row.declaredValue ?? 0,
          note: row.note ?? '',
          source: 'manual' as const,
          needsRelabel: hasTakealotDocuments,
        }))])
      })
    } catch (err) {
      notifyIfUserError(err, '导入失败')
    }
  }

  const availableProducts = listShippableOutboundItems(customerId ?? undefined, { catalogOnly })
  const parseMissing = takealotParsedDoc ? takealotMissingFields(takealotParsedDoc, isTfs ? 'tfs' : 'takealot') : []
  const parsedFieldCount = takealotParsedDoc ? 7 - parseMissing.length : 0

  if (isDetail && !editOrder) return <div className="page-shell"><p>出库单不存在或无权查看。</p><Link to="/outbound/records">返回出库记录</Link></div>
  if (editId && !editOrder && !saving && !submissionUncertain) return <div className="page-shell"><p role="alert">未找到可编辑的出库草稿，单据可能已提交或无权查看。</p><Link to="/outbound/records">返回出库记录</Link></div>

  return (
    <div className="page-shell pb-24">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[11px] font-medium tracking-wide text-primary-600">出库单 · 预约发货</p>
          <h1 className="text-2xl font-semibold tracking-tight text-text-primary">{isDetail ? '出库单详情' : '预约发货'}</h1>
          {isDetail && (
            <p className="mt-1 text-sm text-text-secondary">
              {`${editOrder?.outboundNo} · ${editOrder?.status === 'locked' ? '待拣货' : statusLabels[editOrder?.status || ''] || editOrder?.status}`}
            </p>
          )}
        </div>
        <Link to="/outbound/records" className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-white px-3 py-2 text-xs font-medium text-text-secondary hover:bg-surface-muted">
          <ListOrdered className="h-3.5 w-3.5" /> 查看出库记录
        </Link>
      </div>

      {isDetail && detailError && <p role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{detailError}</p>}
      <fieldset disabled={isDetail || saving || Boolean(pendingSubmission) || submissionUncertain} className="min-w-0 border-0 p-0 m-0">
      {!hasTakealotDocuments && (
      <Card className="mb-4 overflow-hidden border-primary-200">
        <div className="border-b border-border-light px-5 py-4">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-primary-600">先上传，再填单</p>
          <div className="mt-1 flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-text-primary">附件上传</h2>
              <p className="mt-1 text-xs text-text-muted">
                上传面单、装箱清单等出库相关文件（可选，支持多文件）
              </p>
            </div>
            {attachments.length > 0 && (
              <span className="rounded-full bg-emerald-50 px-3 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-100">
                已上传 {attachments.length} 个文件
              </span>
            )}
          </div>
        </div>

        <div className="p-5">
          <input
            ref={generalAttachmentRef}
            type="file"
            multiple
            className="hidden"
            onChange={e => {
              void onPickGeneralAttachments(e.target.files)
              e.currentTarget.value = ''
            }}
          />
          <button
            type="button"
            onClick={() => generalAttachmentRef.current?.click()}
            className="w-full rounded-xl border-2 border-dashed border-border px-5 py-6 text-center transition-colors hover:border-primary-300 hover:bg-surface-muted/40"
          >
            <Upload className="mx-auto h-6 w-6 text-primary-500" />
            <p className="mt-2 text-sm font-semibold text-text-primary">点击选择或拖入文件</p>
            <p className="mt-1 text-[11px] text-text-muted">支持 PDF、图片、Excel 等常见格式，可多选</p>
          </button>

          {attachments.length > 0 && (
            <ul className="mt-4 space-y-2">
              {attachments.map(attachment => (
                <li
                  key={`${attachment.fileName}-${attachment.uploadedAt}`}
                  className="flex items-center justify-between gap-3 rounded-lg border border-border-light bg-surface-muted/30 px-3 py-2"
                >
                  <span className="truncate text-xs text-text-secondary">{attachment.fileName}</span>
                  <button
                    type="button"
                    onClick={() => removeGeneralAttachment(attachment.fileName)}
                    className="shrink-0 text-red-500 hover:text-red-700"
                    aria-label={`删除 ${attachment.fileName}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>
      )}

      {hasTakealotDocuments && (
      <Card className="mb-4 overflow-hidden border-primary-200">
        <div className="border-b border-border-light px-5 py-4">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-primary-600">先上传，再填单</p>
          <div className="mt-1 flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-text-primary">{isTfs ? 'TFS 文件智能识别' : 'Takealot 文件智能识别'}</h2>
              <p className="mt-1 text-xs text-text-muted">
                {isTfs ? '可一次上传 TFS 面单、发货清单、外箱标和 SKU 标签。自动识别 PO、目的地区、收件地址和最早送达日期；每个 990 条码只需一张可用标签。' : skuLabelRequired
                  ? '请上传预约单、发货清单、外箱标，以及需换标 SKU 的标签。每个 990 条码只需一张可用标签，发货件数以清单为准。不换标 SKU 可出现在同一份标签 PDF 中。'
                  : '本单全部不换标，只需上传预约单、发货清单和外箱标，不必上传 SKU 标签。若部分 SKU 要换标，请在货品明细中打开「换标」。'}
              </p>
            </div>
            {takealotParsedDoc && (
              <span className="rounded-full bg-emerald-50 px-3 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-100">
                已识别 {parsedFieldCount}/7 类字段
              </span>
            )}
          </div>
        </div>

        <div className="p-5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.txt,.csv,application/pdf,text/plain,text/csv"
            multiple
            className="hidden"
            onChange={e => {
              void onPickAttachment(e.target.files, 'auto')
              e.currentTarget.value = ''
            }}
          />
          <button
            type="button"
            disabled={parseBusy}
            onClick={() => fileInputRef.current?.click()}
            onDragEnter={e => {
              e.preventDefault()
              setDraggingFiles(true)
            }}
            onDragOver={e => e.preventDefault()}
            onDragLeave={() => setDraggingFiles(false)}
            onDrop={e => {
              e.preventDefault()
              setDraggingFiles(false)
              void onPickAttachment(e.dataTransfer.files, 'auto')
            }}
            className={`w-full rounded-xl border-2 border-dashed px-5 py-6 text-center transition-colors ${
              draggingFiles ? 'border-primary-500 bg-primary-50' : 'border-primary-200 bg-primary-50/30 hover:border-primary-400'
            }`}
          >
            <Upload className="mx-auto h-6 w-6 text-primary-500" />
            <p className="mt-2 text-sm font-semibold text-text-primary">
              {parseBusy ? '正在读取并识别文件…' : `点击选择或拖入 ${isTfs ? 'TFS' : 'Takealot'} 文件`}
            </p>
            <p className="mt-1 text-[11px] text-text-muted">支持多选或逐个添加；自动分类并核对文件是否属于同一单</p>
          </button>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {documentItems.map(item => {
              const uploaded = attachments.filter(attachment =>
                attachment.fileType === item.fileType
                && attachment.labelRole === 'sourceDocument')
              const sourceFile = uploaded[0]
              return (
                <div key={item.fileType} className="relative">
                  <input
                    type="file"
                    accept=".pdf,application/pdf"
                    className="hidden"
                    ref={element => { takealotFileRefs.current[item.fileType] = element }}
                    onChange={e => {
                      void onPickAttachment(e.target.files, item.fileType)
                      e.currentTarget.value = ''
                    }}
                  />
                  <button
                    type="button"
                    disabled={parseBusy}
                    onClick={() => takealotFileRefs.current[item.fileType]?.click()}
                    className={`w-full rounded-lg border bg-surface-muted/40 px-3 py-2.5 text-left hover:border-primary-300 hover:bg-primary-50/30 ${
                      sourceFile ? 'border-emerald-200 pr-9' : 'border-border-light'
                    }`}
                  >
                    <p className="text-xs font-medium text-text-secondary">
                      {item.label}
                      {item.fileType === TAKEALOT_ATTACHMENT_KINDS.skuLabel && !skuLabelRequired && (
                        <span className="ml-1 font-normal text-text-muted">选填</span>
                      )}
                    </p>
                    <p
                      className={`mt-0.5 truncate text-[10px] ${sourceFile ? 'text-emerald-700' : 'text-text-muted'}`}
                      title={sourceFile?.fileName}
                    >
                      {sourceFile ? sourceFile.fileName : '一次上传一个'}
                    </p>
                  </button>
                  {sourceFile && (
                    <button
                      type="button"
                      disabled={parseBusy}
                      onClick={() => removeTakealotSourceFile(item.fileType, sourceFile.fileName)}
                      className="absolute right-1.5 top-1.5 rounded-md p-1 text-red-500 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
                      aria-label={`删除 ${sourceFile.fileName}`}
                      title="删除这个文件"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )
            })}
          </div>

          {takealotParseHint && (
            <div className="mt-4 rounded-lg bg-emerald-50 px-3 py-3 ring-1 ring-emerald-100">
              <p className="text-xs font-medium text-emerald-800">已自动填写：{takealotParseHint}</p>
              {isTfs && takealotParsedDoc?.recipient && !recipientPhone.trim() && (
                <p className="mt-1 text-[11px] text-amber-700">面单未提供联系电话，请在收件人信息中补填。</p>
              )}
              {parseMissing.length > 0 && (
                <p className="mt-1 text-[11px] text-amber-700">仍需补充：{parseMissing.join('、')}</p>
              )}
            </div>
          )}
          {parseErrors.length > 0 && (
            <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-[11px] text-red-800 ring-1 ring-red-100">
              {parseErrors.map(error => <p key={error}>{error}</p>)}
            </div>
          )}
          {takealotParsedDoc && (
            <div className="mt-4 overflow-hidden rounded-xl border border-border-light bg-white">
              <div className={`border-b px-4 py-3 ${
                takealotValidationBlockers.length
                  ? 'border-red-100 bg-red-50/70'
                  : 'border-emerald-100 bg-emerald-50/70'
              }`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {takealotValidationBlockers.length
                      ? <XCircle className="h-4 w-4 text-red-600" />
                      : <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                    <div>
                      <p className="text-xs font-semibold text-text-primary">{isTfs ? 'TFS' : 'Takealot'} 提交校验</p>
                      <p className="text-[10px] text-text-muted">
                        {takealotValidationBlockers.length
                          ? `${takealotValidationBlockers.length} 项阻塞，修复后才能提交`
                          : '文件、条码映射已通过；SKU 标签仅核对应换标行'}
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-4 font-mono text-[11px] text-text-secondary">
                    <span>清单 {expectedTotal}</span>
                    <span>标签 {observedTotal}</span>
                    <span>裁切 {labelCrops.length}</span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 border-b border-border-light sm:grid-cols-4">
                {documentItems.map(item => {
                  const uploaded = sourceAttachmentTypes.has(item.fileType)
                  const optional = item.fileType === TAKEALOT_ATTACHMENT_KINDS.skuLabel && !skuLabelRequired
                  const missing = !uploaded && !optional
                  return (
                    <div key={item.fileType} className="flex items-center gap-1.5 border-r border-border-light px-3 py-2 text-[10px] last:border-r-0">
                      {uploaded
                        ? <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                        : optional
                          ? <CheckCircle2 className="h-3 w-3 text-text-muted" />
                          : <XCircle className="h-3 w-3 text-red-500" />}
                      <span className={missing ? 'text-red-700' : 'text-text-secondary'}>
                        {item.label}{optional ? '（免传）' : ''}
                      </span>
                    </div>
                  )
                })}
              </div>

              {takealotWarnings.length > 0 && (
                <div className="border-b border-amber-100 bg-amber-50 px-4 py-2">
                  {takealotWarnings.map(warning => (
                    <p key={warning} className="flex items-center gap-1.5 text-[10px] text-amber-800">
                      <AlertTriangle className="h-3 w-3" /> {warning}（仅提醒，不阻塞提交）
                    </p>
                  ))}
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-left text-[11px]">
                  <thead className="bg-surface-muted/60 text-text-muted">
                    <tr>
                      <th className="px-3 py-2 font-medium">990 条码</th>
                      <th className="px-3 py-2 font-medium">产品</th>
                      <th className="px-3 py-2 text-center font-medium">清单件数</th>
                      <th className="px-3 py-2 text-center font-medium">标签张数</th>
                      <th className="px-3 py-2 text-center font-medium">裁切</th>
                      <th className="px-3 py-2 font-medium">仓库 SKU</th>
                      <th className="px-3 py-2 font-medium">状态</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-light">
                    {takealotValidationRows.map(row => {
                      const issues = rowDisplayIssues(row)
                      const skipQty = skipSkuLabelQtyIssue(row)
                      return (
                      <tr key={row.barcode}>
                        <td className="px-3 py-2 font-mono text-text-primary">{row.barcode}</td>
                        <td className="max-w-[220px] truncate px-3 py-2 text-text-secondary" title={row.title}>{row.title || '—'}</td>
                        <td className="px-3 py-2 text-center font-semibold">{row.expectedQty}</td>
                        <td className={`px-3 py-2 text-center font-semibold ${skipQty || takealotLabelPresenceIssues(row.expectedQty, row.observedQty).length === 0 ? 'text-emerald-700' : 'text-red-700'}`}>{row.observedQty}</td>
                        <td className="px-3 py-2 text-center">{row.cropCount}</td>
                        <td className="px-3 py-2">
                          {row.resolution.status === 'resolved'
                            ? <MonoCode>{row.resolution.product.internalSku}</MonoCode>
                            : <span className="text-text-muted">—</span>}
                        </td>
                        <td className="px-3 py-2">
                          {issues.length === 0 ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700">
                              <CheckCircle2 className="h-3 w-3" /> {skipQty ? '不换标' : '通过'}
                            </span>
                          ) : (
                            <div className="flex items-center gap-2">
                              <span className="text-red-700">{issues.join('、')}</span>
                              {row.resolution.status === 'unmatched' && (
                                <button
                                  type="button"
                                  onClick={() => openQuickBind(row)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary-50 px-2 py-1 font-medium text-primary-700 hover:bg-primary-100"
                                >
                                  <Link2 className="h-3 w-3" /> 快速绑定
                                </button>
                              )}
                              {row.resolution.status === 'ambiguous' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const query = new URLSearchParams({ barcode: row.barcode, title: row.title || '' })
                                    window.open(`/codes?${query.toString()}`, '_blank', 'noopener,noreferrer')
                                  }}
                                  className="shrink-0 font-medium text-primary-700 hover:underline"
                                >
                                  处理冲突
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                      )
                    })}
                    {takealotValidationRows.length === 0 && (
                      <tr><td colSpan={7} className="px-3 py-6 text-center text-text-muted">尚未解析到清单条码或产品标签</td></tr>
                    )}
                  </tbody>
                </table>
              </div>

              {takealotValidationBlockers.length > 0 && (
                <div className="border-t border-red-100 bg-red-50/50 px-4 py-2 text-[10px] text-red-800">
                  {takealotValidationBlockers.slice(0, 6).map(blocker => <p key={blocker}>• {blocker}</p>)}
                  {takealotValidationBlockers.length > 6 && <p>• 另有 {takealotValidationBlockers.length - 6} 项</p>}
                </div>
              )}
            </div>
          )}
        </div>
      </Card>
      )}

      <div className="space-y-4">
        <FormSection num={1} title="出库信息">
          <FormGrid cols={3}>
            <FormField label="发货仓库" required>
              <select value={SHIP_WAREHOUSE_ID} className={formSelect()} disabled>
                <option value={SHIP_WAREHOUSE_ID}>{SHIP_WAREHOUSE_ID}</option>
              </select>
            </FormField>
            <FormField label="出库类型" required>
              <select
                className={formSelect()}
                value={outboundType}
                onChange={e => setOutboundType(e.target.value)}
              >
                {OUTBOUND_TYPE_OPTIONS.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </FormField>
            <FormField label="出库单号" hint="提交后由系统自动生成">
              <input className={formInput()} value={editOrder?.outboundNo || '提交后自动生成'} readOnly disabled />
            </FormField>
            <FormField label="参考号" hint="客户自行填写，用于对账（PO 号、内部单号等）">
              <input
                value={refNo}
                onChange={e => setRefNo(e.target.value)}
                className={formInput()}
                placeholder="选填，如 PO-20260706"
              />
            </FormField>
            <FormField label="平台">
              <select
                value={hasTakealotDocuments ? 'Takealot' : platform}
                onChange={e => setPlatform(e.target.value)}
                className={formSelect()}
                disabled={hasTakealotDocuments}
              >
                {PLATFORM_OPTIONS.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            </FormField>
            {isTakealot && (
              <>
                <FormField label="Takealot 目的仓" required>
                  <select
                    value={takealotDestWarehouse}
                    onChange={e => {
                      destinationExplicitlySelected.current = true
                      setTakealotDestWarehouse(e.target.value)
                    }}
                    className={formSelect()}
                  >
                    {fulfillmentWarehouses.map(w => (
                      <option key={w.id} value={w.id}>{`${w.id.toUpperCase()} · ${w.city}`}</option>
                    ))}
                  </select>
                </FormField>
                <FormField label="PO单号" hint="Takealot 入仓 PO，上传文件后可自动识别">
                  <input className={formInput()} placeholder="PO单号" value={refNo} onChange={e => setRefNo(e.target.value)} />
                </FormField>
                <FormField label="店铺名称" hint="上传清单/预约单后可自动识别">
                  <input className={formInput()} placeholder="Seller / 店铺名" value={sellerStoreName} onChange={e => setSellerStoreName(e.target.value)} />
                </FormField>
                <FormField label="Seller ID">
                  <input className={formInput()} placeholder="29896140" value={takealotSellerId} onChange={e => setTakealotSellerId(e.target.value)} />
                </FormField>
                <FormField label="Booking Reference" hint="预约单自动识别">
                  <input className={formInput()} placeholder="TAL..." value={takealotBookingRef} onChange={e => setTakealotBookingRef(e.target.value)} />
                </FormField>
                <FormField label="Shipment Due Date" hint="发货清单自动识别">
                  <input type="date" className={formInput()} value={shipmentDueDate} onChange={e => setShipmentDueDate(e.target.value)} />
                </FormField>
              </>
            )}
            {!isTakealot && (
              <>
                <FormField label="发货地区" required hint="选择目的地区，费用按地区价格模板试算">
                  <select
                    value={dispatchRuleId}
                    onChange={e => applyDispatchRule(e.target.value)}
                    className={formSelect()}
                  >
                    {activeDispatchRules.map(r => (
                      <option key={r.id} value={r.id}>{r.label}</option>
                    ))}
                  </select>
                </FormField>
              </>
            )}
            {isTfs && (
              <>
                <FormField label="TFS 快递参考号" hint="从快递面单 Reference 自动识别">
                  <input
                    className={formInput()}
                    value={takealotParsedDoc?.courierReference || takealotBookingRef || recoveredTfsMeta?.courierReference || ''}
                    readOnly
                  />
                </FormField>
                <FormField label="包裹数" hint="从面单 Parcels 识别，与货品件数分别统计">
                  <input
                    className={formInput()}
                    value={takealotParsedDoc?.parcelCount ?? tfsParcelCount ?? recoveredTfsMeta?.parcelCount ?? ''}
                    readOnly
                  />
                </FormField>
              </>
            )}
            <FormField label={scheduleFieldLabel} required hint={isTfs ? '从 TFS 面单 Earliest delivery 识别，不代表已预约送仓时间' : isTakealot ? '上传预约单后可自动识别日期与时间' : '请选择预约发货日期与时间'}>
              <input
                type={isTfs ? 'date' : 'datetime-local'}
                className={formInput()}
                value={scheduledDeliveryDate}
                onChange={e => setScheduledDeliveryDate(e.target.value)}
              />
            </FormField>
            <FormField label="订单件数">
              <input type="number" className={formInput()} value={lines.reduce((s, l) => s + l.qty, 0) || ''} readOnly />
            </FormField>
          </FormGrid>
          <div className="mt-4">
            <FormField label="订单备注">
              <textarea
                className={formTextarea()}
                placeholder="特殊处理说明、贴标要求等"
                value={remark}
                onChange={e => setRemark(e.target.value)}
              />
            </FormField>
          </div>
        </FormSection>

        {needsRecipient && (
          <FormSection num={2} title="收件人信息">
            <FormGrid cols={3}>
              <FormField label="收件人姓名" required>
                <input className={formInput()} placeholder="Consignee Name" value={recipientName} onChange={e => setRecipientName(e.target.value)} />
              </FormField>
              <FormField label="省/州">
                <input className={formInput()} placeholder="Province / State" value={recipientProvince} onChange={e => setRecipientProvince(e.target.value)} />
              </FormField>
              <FormField label="城市" required>
                <input className={formInput()} placeholder="City" value={recipientCity} onChange={e => setRecipientCity(e.target.value)} />
              </FormField>
              <FormField label="邮编" required>
                <input className={formInput()} placeholder="Postal Code" value={recipientPostalCode} onChange={e => setRecipientPostalCode(e.target.value)} />
              </FormField>
              <FormField label="电话" required>
                <input className={formInput()} placeholder="+27 ..." value={recipientPhone} onChange={e => setRecipientPhone(e.target.value)} />
              </FormField>
              <FormField label="地址1" required className="sm:col-span-2 lg:col-span-3">
                <input className={formInput()} placeholder="Street Address Line 1" value={recipientAddress1} onChange={e => setRecipientAddress1(e.target.value)} />
              </FormField>
              <FormField label="地址2" className="sm:col-span-2 lg:col-span-3">
                <input className={formInput()} placeholder="Street Address Line 2 (optional)" value={recipientAddress2} onChange={e => setRecipientAddress2(e.target.value)} />
              </FormField>
              <FormField label="邮箱">
                <input type="email" className={formInput()} placeholder="email@example.com" value={recipientEmail} onChange={e => setRecipientEmail(e.target.value)} />
              </FormField>
            </FormGrid>
          </FormSection>
        )}

        <FormSection
          num={needsRecipient ? 3 : 2}
          title="货品选择"
          action={
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setSkuPickerOpen(true)}><Plus className="h-3.5 w-3.5" /> 增加</Button>
              <Button variant="secondary" size="sm" onClick={clearLines}>清除</Button>
              {hasTakealotDocuments && lines.length > 0 && (
                <>
                  <Button variant="secondary" size="sm" onClick={() => setLines(prev => prev.map(l => ({ ...l, needsRelabel: true })))}>全部换标</Button>
                  <Button variant="secondary" size="sm" onClick={() => setLines(prev => prev.map(l => ({ ...l, needsRelabel: false })))}>全部不换标</Button>
                </>
              )}
              <Button variant="secondary" size="sm" onClick={downloadOutboundLineTemplate}>下载模板</Button>
              <Button variant="secondary" size="sm" onClick={() => void handleBatchUploadLines()}>
                <Upload className="h-3.5 w-3.5" /> 批量上传
              </Button>
            </div>
          }
        >
          <ImportTemplateLegend columns={OUTBOUND_LINE_COLUMNS} />

          <Card className="overflow-hidden">
            <Table>
              <thead className="table-head">
                <tr>
                  <th>SKU</th>
                  <th>产品标题</th>
                  <th>数量</th>
                  {hasTakealotDocuments && <th>换标</th>}
                  <th>申报品名</th>
                  <th>申报价值</th>
                  <th>备注</th>
                  <th className="table-ops">操作</th>
                </tr>
              </thead>
              <tbody className="table-body">
                {lines.length === 0 ? (
                  <tr>
                    <td colSpan={hasTakealotDocuments ? 8 : 7} className="table-cell py-8 text-center text-xs text-text-muted">
                      暂无货品，请点击「增加」选择 SKU，或使用批量上传
                      {availableProducts.length > 0 && (
                        <span className="mt-2 block text-[10px]">
                          可匹配库存：{availableProducts.slice(0, 3).map(p => displaySku(p.sku, customerId)).join('、')} 等
                        </span>
                      )}
                    </td>
                  </tr>
                ) : lines.map(row => {
                  const maxQty = getRemainingShippableQty(row.sku, row.id)
                  const overMax = row.qty > maxQty
                  return (
                  <tr key={row.id} className="table-row">
                    <td className="table-cell"><MonoCode>{displaySku(row.sku, customerId)}</MonoCode></td>
                    <td className="table-cell text-xs">{row.name}</td>
                    <td className="table-cell align-top">
                      <input
                        type="number"
                        min={1}
                        value={row.qty}
                        onChange={e => updateLineQty(row.id, Number(e.target.value))}
                        className={formInput('w-24 py-1 text-xs')}
                      />
                      <p className={`mt-1 text-[10px] ${overMax ? 'text-amber-700' : 'text-text-muted'}`}>
                        仓库可发 {maxQty.toLocaleString()} 件
                        {overMax ? ' · 已超出' : ''}
                      </p>
                    </td>
                    {hasTakealotDocuments && (
                      <td className="table-cell">
                        <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
                          <input
                            type="checkbox"
                            checked={row.needsRelabel}
                            onChange={e => setLines(prev => prev.map(l => l.id === row.id ? { ...l, needsRelabel: e.target.checked } : l))}
                          />
                          需换标
                        </label>
                      </td>
                    )}
                    <td className="table-cell text-xs">{row.declaredName}</td>
                    <td className="table-cell text-xs">{row.declaredValue > 0 ? formatCurrency(row.declaredValue) : '—'}</td>
                    <td className="table-cell text-xs text-text-muted">{row.note || '—'}</td>
                    <td className="table-cell">
                      <button
                        type="button"
                        onClick={() => removeLine(row)}
                        className="text-red-500 hover:text-red-700"
                        aria-label={`删除 ${displaySku(row.sku, customerId)}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </Table>
          </Card>
          {lines.length > 0 && (
            <p className="mt-2 text-xs text-text-muted">
              合计 {lines.length} 行 · {lines.reduce((s, l) => s + l.qty, 0)} 件
              {hasTakealotDocuments && (
                <> · 需换标 {lines.filter(l => l.needsRelabel).length} 行{!anyNeedsRelabel ? ' · 全部不换标，无需上传 SKU 标签' : ''}</>
              )}
            </p>
          )}
          <p className="mt-2 text-[11px] text-text-muted">提交后海外仓将执行打包发货，物流单号与签收单在「订单与出库」中查看</p>
        </FormSection>

        {feeEstimate && (
          <FormSection num={needsRecipient ? 4 : 3} title={isDetail ? '预约费用 · 预扣款' : '费用试算 · 预扣款'}>
            <div className="rounded-xl bg-amber-50 p-4 ring-1 ring-amber-100">
              <p className="text-xs font-semibold text-amber-900">
                {isDetail ? `预约时预扣费用 · 价格模板「${editOrder?.priceTemplateName || '预约时模板'}」` : `按 ${effectiveDestRegion.toUpperCase()} 价格模板「${priceTemplate.name}」试算 · 提交时从余额预扣`}
              </p>
              <p className="mt-1 text-[11px] text-amber-800">
                {feeEstimate.pickupOnly
                  ? `自提 · ${regionLabel(feeEstimate.destRegion, regionDispatchRules)} · 操作费 + 自提费 · 体积 ${feeEstimate.totalVolumeM3.toFixed(4)} m³ · 重量 ${feeEstimate.totalWeightKg.toFixed(2)} kg`
                  : `${regionLabel(feeEstimate.destRegion, regionDispatchRules)} · 体积 ${feeEstimate.totalVolumeM3.toFixed(4)} m³ · 重量 ${feeEstimate.totalWeightKg.toFixed(2)} kg（依据 SKU 长宽高）`}
              </p>
              <ul className="mt-3 space-y-2">
                {feeEstimate.lines.map(f => (
                  <li key={f.type} className="flex items-start justify-between gap-3 text-xs">
                    <div>
                      <p className="font-medium text-text-primary">{f.label}</p>
                      <p className="text-[10px] text-text-muted">{f.detail}</p>
                    </div>
                    <span className="shrink-0 font-semibold text-amber-900">{formatCurrency(f.amount)}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex items-center justify-between border-t border-amber-200/60 pt-3">
                <span className="text-xs font-semibold text-amber-900">预扣合计</span>
                <span className="text-sm font-bold text-amber-900">{formatCurrency(feeEstimate.total)}</span>
              </div>
              {!isDetail && <p className="mt-2 text-[10px] text-amber-700">
                当前余额 {formatCurrency(creditBalance)}
                {creditBalance < feeEstimate.total && ' · 余额不足，请先充值'}
              </p>}
            </div>
          </FormSection>
        )}
      </div>

      </fieldset>
      {submissionFeedback && <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm whitespace-pre-wrap text-red-800">
        {submissionFeedback}
        {submissionUncertain && <Link to="/outbound/records" className="mt-2 block font-medium underline">返回出库记录核对结果</Link>}
      </div>}
      {isDetail && editOrder?.status === 'pending' && <div role="status" className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">正在核对仓库接单结果，请刷新出库记录确认，请勿重复提交。</div>}
      {isDetail && editOrder?.status === 'exception' && (
        <section className="mt-4 rounded-xl border border-red-200 bg-red-50 p-5" aria-label="出库异常情况">
          <h2 className="text-sm font-semibold text-red-800">出库异常情况</h2>
          <dl className="mt-3 space-y-3 text-sm">
            <div><dt className="font-medium text-red-800">异常类型</dt><dd className="mt-1 text-red-700">{({ delivery_failure: '配送失败', missed_booking: '错过预约', customer_cancelled: '客户取消', platform_cancelled: '平台取消', document_missing: '文件缺失', system_sync: '系统同步异常', other: '其他异常' } as Record<string, string>)[editOrder.exceptionCode || ''] || editOrder.exceptionCode || '未填写异常类型'}</dd></div>
            <div><dt className="font-medium text-red-800">异常说明</dt><dd className="mt-1 whitespace-pre-wrap break-words text-red-700">{editOrder.exceptionReason || '仓库暂未填写异常说明'}</dd></div>
          </dl>
        </section>
      )}
      {isDetail ? <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-border-light bg-white/95 px-6 py-4 lg:pl-[220px]">
        <div className="mx-auto flex max-w-[1280px] items-center justify-between gap-3">
          <p className="text-xs text-text-muted">{detailLoading ? '正在核对仓库状态…' : editOrder?.status === 'locked' ? '待拣货，可以撤回预约。' : editOrder?.status === 'pending' ? '接单结果待核对，请刷新出库记录。' : editOrder?.status === 'cancelled' ? '出库单已撤回。' : editOrder?.status === 'draft' ? '草稿尚未预约发货。' : '仓库已开始处理，不能撤回。'}</p>
          <div className="flex gap-2"><Button variant="secondary" onClick={goRecords}>返回出库记录</Button>{editOrder?.status === 'locked' && can('outbound:write') && <Button disabled={detailLoading || Boolean(detailError) || withdrawing} onClick={() => void withdraw()}>{withdrawing ? '撤回中…' : '撤回出库单'}</Button>}</div>
        </div>
      </div> : <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-border-light bg-white/95 px-6 py-4 backdrop-blur-sm lg:pl-[220px]">
        <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-3">
          <p className="hidden text-xs text-text-muted sm:block">
            {feeEstimate
              ? `提交将预扣 ${formatCurrency(feeEstimate.total)} · 锁定库存并进入拣货`
              : '提交后锁定库存并进入拣货，可在出库记录跟踪进度'}
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" disabled={saving} onClick={goRecords}>{submissionUncertain ? '返回出库记录' : '取消'}</Button>
            <Button variant="secondary" disabled={parseBusy || saving || Boolean(pendingSubmission) || submissionUncertain} onClick={() => void handleSubmit(true)}>{savingAction === 'draft' ? '保存中…' : '保存草稿'}</Button>
            <Button
              disabled={parseBusy || saving || Boolean(pendingSubmission) || submissionUncertain || (hasTakealotDocuments && takealotValidationBlockers.length > 0)}
              title={hasTakealotDocuments && takealotValidationBlockers.length ? '请先修复文件校验阻塞项' : undefined}
              onClick={() => void handleSubmit(false)}
            >
              {savingAction === 'submit' ? '提交中…' : parseBusy ? '正在校验文件…' : '提交并锁定库存'}
            </Button>
          </div>
          {hasTakealotDocuments && !parseBusy && takealotValidationBlockers.length > 0 && (
            <p className="w-full text-xs text-red-600" role="status">
              暂不能提交：{takealotValidationBlockers[0]}{takealotValidationBlockers.length > 1 ? `（共 ${takealotValidationBlockers.length} 项，请查看上方文件校验）` : ''}
            </p>
          )}
        </div>
      </div>

      }
      {pendingSubmission && <OutboundSubmitDialog order={pendingSubmission} busy={saving} onCancel={() => setPendingSubmission(null)} onConfirm={() => void executeSubmission(pendingSubmission, false)} />}
      <OutboundSkuPickerModal
        open={skuPickerOpen}
        onClose={() => setSkuPickerOpen(false)}
        customerId={customerId ?? undefined}
        catalogOnly={catalogOnly}
        stockSource={pickerStockSource}
        lines={lines}
        onConfirm={applySkuPickerLines}
      />

      <PlatformBindingModal
        shipmentOnly
        open={Boolean(quickBindTarget)}
        editing={quickBindEditing}
        customerId={customerId ?? undefined}
        initialValues={{
          platform: 'Takealot',
          storeId: quickBindStore?.id,
          platformBarcode: quickBindTarget?.barcode || '',
          platformTitle: quickBindTarget?.title || '',
          stockSource: role === 'catalog' ? 'catalog' : 'owned',
        }}
        onClose={() => setQuickBindTarget(null)}
        onSave={(form, previous) => void saveQuickBinding(form, previous)}
      />
    </div>
  )
}
