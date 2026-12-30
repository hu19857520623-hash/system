import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, Calculator, CheckCircle2, Trash2, Upload } from 'lucide-react'
import { Button, PageHeader } from '../components/ui'
import SearchableSelect from '../components/ui/SearchableSelect'
import SkuFuzzyPicker from '../components/ui/SkuFuzzyPicker'
import { FormField, FormGrid, FormSection, formInput, formSelect, formTextarea } from '../components/ui/form'
import { AdminCustomerFilter } from '../components/admin/AdminCustomerFilter'
import { useRole } from '../auth/RoleContext'
import { useDataScope } from '../auth/useDataScope'
import { isSysAdmin } from '../data/dataScope'
import { useProducts } from '../data/inventoryStore'
import { getCustomerSkuDisplay } from '../data/skuCode'
import type { Product } from '../data/mockData'
import { notifyIfUserError, notifySuccess } from '../utils/userNotify'
import {
  WORK_ORDER_ALLOWED_FILE_ACCEPT,
  WORK_ORDER_FILE_MAX_BYTES,
  WORK_ORDER_SERVICE_TYPES,
  createWorkOrder,
  estimateWorkOrder,
  formatWorkOrderMoney,
  getWorkOrderOptions,
  isAllowedWorkOrderFile,
  uploadWorkOrderTempAttachment,
  type WorkOrderEstimateResult,
  type WorkOrderServiceType,
  type WorkOrderStagedAttachment,
  type WorkOrderWarehouseOption,
} from '../api/workOrders'

const SERVICE_OPTIONS = WORK_ORDER_SERVICE_TYPES.map((s) => ({ value: s.code, label: s.label }))

function generateClientRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `wo-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
}

export default function WorkOrderCreate() {
  const navigate = useNavigate()
  const { role, customerCode: sessionCustomerCode } = useRole()
  const dataScope = useDataScope()
  const admin = isSysAdmin(role)
  const effectiveCustomerCode = admin
    ? (dataScope.customerFilter === 'all' ? '' : dataScope.activeCustomerCode)
    : sessionCustomerCode
  const effectiveCustomerId = dataScope.activeCustomerId || undefined
  // 订阅商品快照，确保异步引导完成后模糊搜索可立即命中最新商品
  useProducts()

  const [warehouses, setWarehouses] = useState<WorkOrderWarehouseOption[]>([])
  const [optionsLoading, setOptionsLoading] = useState(true)

  // 基础必填
  const [serviceType, setServiceType] = useState<string>('')
  const [warehouseCode, setWarehouseCode] = useState<string>('')

  // 动态字段
  const [sku, setSku] = useState('')
  const [selectedProductName, setSelectedProductName] = useState('')
  const [boxNo, setBoxNo] = useState('')
  const [qty, setQty] = useState<number>(1)
  const [operationNote, setOperationNote] = useState('')
  const [labelRequirement, setLabelRequirement] = useState('')
  const [stocktakeScope, setStocktakeScope] = useState<'warehouse' | 'location' | 'sku'>('warehouse')
  const [locationCodes, setLocationCodes] = useState('')
  const [skuList, setSkuList] = useState('')
  const [stocktakeSkuSearch, setStocktakeSkuSearch] = useState('')
  const [shootRequirement, setShootRequirement] = useState('')
  const [durationMinutes, setDurationMinutes] = useState<string>('')
  const [serviceDescription, setServiceDescription] = useState('')

  const handleSkuChange = (next: string) => {
    setSku(next)
    setSelectedProductName('')
  }

  const handleSkuSelect = (product: Product) => {
    setSku(getCustomerSkuDisplay(product))
    setSelectedProductName(product.name || '')
  }

  const handleAppendStocktakeSku = (product: Product) => {
    const code = getCustomerSkuDisplay(product).trim()
    if (!code) return
    const existing = skuList
      .split(/[\s,，;；\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!existing.some((item) => item.toUpperCase() === code.toUpperCase())) {
      setSkuList([...existing, code].join(', '))
    }
    setStocktakeSkuSearch('')
  }

  // 可选关联 & 备注
  const [refType, setRefType] = useState<string>('')
  const [refNo, setRefNo] = useState('')
  const [customerRemark, setCustomerRemark] = useState('')

  // 待上传文件
  const [labelFiles, setLabelFiles] = useState<File[]>([])
  const [extraFiles, setExtraFiles] = useState<File[]>([])

  // 预估费用状态
  const [estimating, setEstimating] = useState(false)
  const [estimate, setEstimate] = useState<WorkOrderEstimateResult | null>(null)
  const [estimateError, setEstimateError] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const submitAttemptRef = useRef<{ fingerprint: string; clientRequestId: string } | null>(null)
  const stagedCacheRef = useRef<WeakMap<File, { key: string; staged: WorkOrderStagedAttachment }>>(new WeakMap())

  const handleServiceTypeChange = (nextType: string) => {
    setServiceType(nextType)
    setSku('')
    setSelectedProductName('')
    setBoxNo('')
    setQty(1)
    setOperationNote('')
    setLabelRequirement('')
    setStocktakeScope('warehouse')
    setLocationCodes('')
    setSkuList('')
    setStocktakeSkuSearch('')
    setShootRequirement('')
    setDurationMinutes('')
    setServiceDescription('')
    setLabelFiles([])
    submitAttemptRef.current = null
  }

  const handleStocktakeScopeChange = (nextScope: 'warehouse' | 'location' | 'sku') => {
    setStocktakeScope(nextScope)
    setLocationCodes('')
    setSkuList('')
    setStocktakeSkuSearch('')
    submitAttemptRef.current = null
  }

  useEffect(() => {
    setOptionsLoading(true)
    void getWorkOrderOptions(effectiveCustomerCode || undefined)
      .then((data) => {
        const list = data.warehouses || []
        setWarehouses(list)
        if (!warehouseCode && list.length > 0) {
          setWarehouseCode(list[0].warehouseCode)
        }
      })
      .catch((err) => notifyIfUserError(err))
      .finally(() => setOptionsLoading(false))
  }, [effectiveCustomerCode])

  const isSkuOpType = ['replace_label', 'inspect_sku', 'verify_sku', 'repack_outer'].includes(serviceType)
  const isMediaType = ['take_photo', 'take_video'].includes(serviceType)
  const allowsSkuField = isSkuOpType || isMediaType || serviceType === 'other_service'

  const inferredSkuCount = useMemo(() => {
    if (serviceType === 'stocktake') {
      if (stocktakeScope !== 'sku') return 0
      const tokens = skuList
        .split(/[\s,，;；\n]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
      return new Set(tokens).size
    }
    return allowsSkuField && sku.trim() ? 1 : 0
  }, [allowsSkuField, serviceType, stocktakeScope, sku, skuList])

  const effectiveApplyQty = useMemo(() => {
    if (serviceType === 'stocktake') {
      return Math.max(1, inferredSkuCount)
    }
    return Math.max(1, Math.floor(Number(qty) || 1))
  }, [serviceType, inferredSkuCount, qty])

  const effectiveDurationMinutes = useMemo(() => {
    if (serviceType !== 'take_video' || !durationMinutes) return undefined
    const n = Number(durationMinutes)
    return Number.isFinite(n) && n > 0 ? n : undefined
  }, [serviceType, durationMinutes])

  // 实时计算预估费用
  useEffect(() => {
    if (!serviceType || !warehouseCode || !effectiveCustomerCode) {
      setEstimate(null)
      setEstimateError('')
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      setEstimating(true)
      setEstimateError('')
      try {
        const res = await estimateWorkOrder({
          customerCode: effectiveCustomerCode,
          warehouseCode,
          serviceType,
          applyQty: effectiveApplyQty,
          skuCount: inferredSkuCount,
          durationMinutes: effectiveDurationMinutes,
        })
        if (!cancelled) setEstimate(res)
      } catch (err) {
        if (!cancelled) {
          setEstimate(null)
          setEstimateError(err instanceof Error ? err.message : '无法计算预估费用')
        }
      } finally {
        if (!cancelled) setEstimating(false)
      }
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [effectiveCustomerCode, warehouseCode, serviceType, effectiveApplyQty, inferredSkuCount, effectiveDurationMinutes])

  const handleAddFiles = (target: 'label' | 'extra', evt: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(evt.target.files || [])
    evt.target.value = ''
    const valid: File[] = []
    for (const file of selected) {
      if (!isAllowedWorkOrderFile(file)) {
        notifyIfUserError(new Error(`文件「${file.name}」格式不支持（仅支持图片、PDF、Office、CSV、TXT、ZIP）`))
        continue
      }
      if (file.size > WORK_ORDER_FILE_MAX_BYTES) {
        notifyIfUserError(new Error(`文件「${file.name}」超过 5MB 大小限制`))
        continue
      }
      valid.push(file)
    }
    if (!valid.length) return
    submitAttemptRef.current = null
    if (target === 'label') setLabelFiles((prev) => [...prev, ...valid])
    else setExtraFiles((prev) => [...prev, ...valid])
  }

  const validateBeforeSubmit = (): string | null => {
    if (!effectiveCustomerCode) return '请先选择具体客户后再提交工单'
    if (!serviceType) return '请选择工单服务类型'
    if (!warehouseCode) return '请选择仓库'
    if (estimateError || !estimate) return estimateError || '当前无生效收费模板或该服务未定价，不允许提交'

    const nQty = Number(qty)
    if (isSkuOpType) {
      if (!sku.trim()) return '请填写 SKU'
      if (!Number.isInteger(nQty) || nQty <= 0) return '请填写大于 0 的数量'
      if (!operationNote.trim()) return '请填写操作说明'
      if (serviceType === 'replace_label' && !labelRequirement.trim() && labelFiles.length === 0) {
        return '更换标签请填写标签要求或上传新标签文件'
      }
    } else if (serviceType === 'stocktake') {
      if (stocktakeScope === 'location' && !locationCodes.trim()) return '按库位盘点时请填写盘点库位'
      if (stocktakeScope === 'sku' && !skuList.trim()) return '按 SKU 盘点时请填写盘点 SKU'
    } else if (isMediaType) {
      if (!sku.trim() && !boxNo.trim()) return '请至少填写 SKU 或箱号'
      if (!shootRequirement.trim()) return '请填写拍摄要求'
      if (!Number.isInteger(nQty) || nQty <= 0) return '请填写大于 0 的数量'
    } else if (serviceType === 'other_service') {
      if (!serviceDescription.trim()) return '请填写服务说明'
      if (!Number.isInteger(nQty) || nQty <= 0) return '请填写大于 0 的数量'
    }
    return null
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const msg = validateBeforeSubmit()
    if (msg) {
      notifyIfUserError(new Error(msg))
      return
    }

    setSubmitting(true)
    try {
      const servicePayload: Record<string, unknown> = {}
      if (allowsSkuField && selectedProductName.trim()) {
        servicePayload.productName = selectedProductName.trim()
      }
      if (isSkuOpType) {
        servicePayload.operationNote = operationNote.trim()
        if (serviceType === 'replace_label' && labelRequirement.trim()) {
          servicePayload.labelRequirement = labelRequirement.trim()
        }
      } else if (serviceType === 'stocktake') {
        servicePayload.stocktakeScope = stocktakeScope
        if (stocktakeScope === 'location') servicePayload.locationCodes = locationCodes.trim()
        if (stocktakeScope === 'sku') servicePayload.skuList = skuList.trim()
      } else if (isMediaType) {
        servicePayload.shootRequirement = shootRequirement.trim()
        if (serviceType === 'take_video' && effectiveDurationMinutes != null) {
          servicePayload.durationMinutes = effectiveDurationMinutes
        }
      } else if (serviceType === 'other_service') {
        servicePayload.serviceDescription = serviceDescription.trim()
      }

      const activeLabelFiles = serviceType === 'replace_label' ? labelFiles : []
      const pendingUploads: Array<{ scene: 'customer_label' | 'customer_attachment'; file: File }> = [
        ...activeLabelFiles.map((file) => ({ scene: 'customer_label' as const, file })),
        ...extraFiles.map((file) => ({ scene: 'customer_attachment' as const, file })),
      ]

      const stagedAttachments: Array<{ token: string; scene: 'customer_label' | 'customer_attachment' }> = []
      for (const item of pendingUploads) {
        const cacheKey = `${effectiveCustomerCode}:${item.scene}`
        const cached = stagedCacheRef.current.get(item.file)
        if (cached && cached.key === cacheKey) {
          stagedAttachments.push({ token: cached.staged.token, scene: item.scene })
          continue
        }
        const uploaded = await uploadWorkOrderTempAttachment(item.scene, item.file, effectiveCustomerCode)
        stagedCacheRef.current.set(item.file, { key: cacheKey, staged: uploaded })
        stagedAttachments.push({ token: uploaded.token, scene: item.scene })
      }

      const bodyWithoutId = {
        customerCode: effectiveCustomerCode,
        warehouseCode,
        serviceType: serviceType as WorkOrderServiceType,
        refType: refType || undefined,
        refNo: refNo.trim() || undefined,
        sku: allowsSkuField ? (sku.trim() || undefined) : undefined,
        boxNo: isMediaType ? (boxNo.trim() || undefined) : undefined,
        applyQty: effectiveApplyQty,
        servicePayload,
        customerRemark: customerRemark.trim() || undefined,
        stagedAttachments: stagedAttachments.length ? stagedAttachments : undefined,
      }
      const fingerprint = JSON.stringify({
        ...bodyWithoutId,
        files: pendingUploads.map((u) => [u.scene, u.file.name, u.file.size, u.file.lastModified]),
      })
      if (!submitAttemptRef.current || submitAttemptRef.current.fingerprint !== fingerprint) {
        submitAttemptRef.current = {
          fingerprint,
          clientRequestId: generateClientRequestId(),
        }
      }

      const created = await createWorkOrder({
        ...bodyWithoutId,
        clientRequestId: submitAttemptRef.current.clientRequestId,
      })

      submitAttemptRef.current = null
      notifySuccess(`工单 ${created.workOrderNo} 已提交，状态为「待处理」`)
      navigate(`/work-orders/${encodeURIComponent(created.workOrderNo)}`)
    } catch (err) {
      notifyIfUserError(err)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <PageHeader
        title="新建工单"
        desc="选择增值服务类型与仓库，系统将按您当前生效的收费模板实时计算预估费用。"
        action={
          <>
            {admin && <AdminCustomerFilter scope={dataScope} />}
            <Button type="button" variant="secondary" size="sm" onClick={() => navigate('/work-orders')}>
              <ArrowLeft className="h-3.5 w-3.5" />
              返回列表
            </Button>
          </>
        }
      />

      {admin && !effectiveCustomerCode && (
        <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          管理员新建工单前，请在右上角先选择具体的归属客户。
        </div>
      )}

      <FormSection num={1} title="基础信息">
        <FormGrid cols={2}>
          <FormField label="工单服务类型" required>
            <SearchableSelect
              value={serviceType}
              onChange={handleServiceTypeChange}
              options={SERVICE_OPTIONS}
              placeholder="请选择"
              searchPlaceholder="搜索工单服务类型..."
            />
          </FormField>
          <FormField label="仓库" required>
            <select
              value={warehouseCode}
              onChange={(e) => setWarehouseCode(e.target.value)}
              disabled={optionsLoading}
              className={formSelect()}
            >
              <option value="">{optionsLoading ? '加载仓库中...' : '请选择仓库'}</option>
              {warehouses.map((w) => (
                <option key={w.warehouseCode} value={w.warehouseCode}>
                  {w.warehouseCode} · {w.warehouseName}
                </option>
              ))}
            </select>
          </FormField>
        </FormGrid>
      </FormSection>

      <FormSection num={2} title="服务内容详情">
        {!serviceType ? (
          <div className="rounded-lg border border-dashed border-border bg-surface-muted/40 py-8 text-center text-sm text-text-muted">
            请先在上方选择「工单服务类型」，系统将显示对应的专属填写项。
          </div>
        ) : isSkuOpType ? (
          <div className="space-y-4">
            <FormGrid cols={2}>
              <FormField label="SKU" required hint={selectedProductName ? `已匹配商品：${selectedProductName}` : '支持按 SKU、品名或条码模糊搜索，也可手动输入'}>
                <SkuFuzzyPicker
                  value={sku}
                  onChange={handleSkuChange}
                  onSelect={handleSkuSelect}
                  customerId={effectiveCustomerId}
                  placeholder="输入 SKU / 品名模糊搜索"
                />
              </FormField>
              <FormField label="数量" required>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={qty}
                  onChange={(e) => setQty(Math.max(1, Number(e.target.value) || 1))}
                  className={formInput()}
                />
              </FormField>
            </FormGrid>
            <FormField label="操作说明" required>
              <textarea
                value={operationNote}
                onChange={(e) => setOperationNote(e.target.value)}
                placeholder="请详细说明操作步骤、注意事项或包装/检查要求"
                className={formTextarea()}
              />
            </FormField>
            {serviceType === 'replace_label' && (
              <div className="space-y-4 rounded-xl border border-primary-100 bg-primary-50/30 p-4">
                <p className="text-xs font-semibold text-primary-800">更换标签专属要求（上传新标签或填写标签要求至少一项）</p>
                <FormField label="标签要求">
                  <textarea
                    value={labelRequirement}
                    onChange={(e) => setLabelRequirement(e.target.value)}
                    placeholder="如：覆盖原条码、粘贴于右上角、使用新条码 99023689..."
                    className={formTextarea()}
                  />
                </FormField>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-text-secondary">上传新标签（支持 PDF / 图片，单个 ≤ 5MB）</label>
                  <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-primary-400 bg-white px-3 py-2 text-xs font-medium text-primary-700 hover:bg-primary-50">
                    <Upload className="h-3.5 w-3.5" />
                    选择新标签文件
                    <input
                      type="file"
                      multiple
                      accept=".pdf,image/jpeg,image/png,image/webp"
                      className="hidden"
                      onChange={(e) => handleAddFiles('label', e)}
                    />
                  </label>
                  {labelFiles.length > 0 && (
                    <ul className="mt-2 space-y-1.5">
                      {labelFiles.map((f, idx) => (
                        <li key={`${f.name}-${idx}`} className="flex items-center justify-between rounded-lg border border-border-light bg-white px-3 py-1.5 text-xs">
                          <span className="truncate">{f.name} ({(f.size / 1024).toFixed(1)} KB)</span>
                          <button
                            type="button"
                            onClick={() => setLabelFiles((prev) => prev.filter((_, i) => i !== idx))}
                            className="text-red-500 hover:text-red-700"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : serviceType === 'stocktake' ? (
          <div className="space-y-4">
            <FormField label="盘点范围" required>
              <div className="flex flex-wrap gap-3">
                {[
                  { code: 'warehouse', label: '按仓库（整仓）' },
                  { code: 'location', label: '按库位' },
                  { code: 'sku', label: '按 SKU' },
                ].map((opt) => (
                  <label
                    key={opt.code}
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border px-4 py-2 text-sm ${
                      stocktakeScope === opt.code
                        ? 'border-primary-500 bg-primary-50 font-medium text-primary-700'
                        : 'border-border bg-white text-text-secondary hover:bg-surface-muted'
                    }`}
                  >
                    <input
                      type="radio"
                      name="stocktakeScope"
                      checked={stocktakeScope === opt.code}
                      onChange={() => handleStocktakeScopeChange(opt.code as 'warehouse' | 'location' | 'sku')}
                    />
                    {opt.label}
                  </label>
                ))}
              </div>
            </FormField>
            {stocktakeScope === 'location' && (
              <FormField label="盘点库位" required hint="多个库位请用逗号或换行分隔">
                <textarea
                  value={locationCodes}
                  onChange={(e) => setLocationCodes(e.target.value)}
                  placeholder="如：A-01-01, A-01-02"
                  className={formTextarea()}
                />
              </FormField>
            )}
            {stocktakeScope === 'sku' && (
              <div className="space-y-3">
                <FormField label="从商品库搜索添加 SKU" hint="选中商品后自动追加到下方盘点列表（自动去重）">
                  <SkuFuzzyPicker
                    value={stocktakeSkuSearch}
                    onChange={setStocktakeSkuSearch}
                    onSelect={handleAppendStocktakeSku}
                    customerId={effectiveCustomerId}
                    placeholder="输入 SKU / 品名搜索并添加到盘点列表"
                  />
                </FormField>
                <FormField label="盘点 SKU" required hint="多个 SKU 请用逗号或换行分隔">
                  <textarea
                    value={skuList}
                    onChange={(e) => setSkuList(e.target.value)}
                    placeholder="如：SKU-JNB-10021, SKU-JNB-10034"
                    className={formTextarea()}
                  />
                </FormField>
              </div>
            )}
          </div>
        ) : isMediaType ? (
          <div className="space-y-4">
            <FormGrid cols={3}>
              <FormField label="SKU" hint={selectedProductName ? `已匹配商品：${selectedProductName}` : 'SKU 与箱号至少填写一项，支持模糊搜索'}>
                <SkuFuzzyPicker
                  value={sku}
                  onChange={handleSkuChange}
                  onSelect={handleSkuSelect}
                  customerId={effectiveCustomerId}
                  placeholder="输入 SKU / 品名模糊搜索"
                />
              </FormField>
              <FormField label="箱号" hint="SKU 与箱号至少填写一项">
                <input value={boxNo} onChange={(e) => setBoxNo(e.target.value)} placeholder="如 RV...-1 或外箱号" className={formInput()} />
              </FormField>
              <FormField label={serviceType === 'take_photo' ? '数量（张 / 件）' : '数量（次 / 个）'} required>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={qty}
                  onChange={(e) => setQty(Math.max(1, Number(e.target.value) || 1))}
                  className={formInput()}
                />
              </FormField>
            </FormGrid>
            {serviceType === 'take_video' && (
              <FormField label="预计视频时长（分钟，可选）" hint="若收费模板按时长计费，将用于预估费用">
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={durationMinutes}
                  onChange={(e) => setDurationMinutes(e.target.value)}
                  placeholder="可选，如 2"
                  className={formInput('max-w-xs')}
                />
              </FormField>
            )}
            <FormField label="拍摄要求" required>
              <textarea
                value={shootRequirement}
                onChange={(e) => setShootRequirement(e.target.value)}
                placeholder="请说明拍摄角度、需清晰展示的条码/外箱/破损部位或功能演示内容"
                className={formTextarea()}
              />
            </FormField>
          </div>
        ) : (
          <div className="space-y-4">
            <FormGrid cols={2}>
              <FormField label="数量" required>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={qty}
                  onChange={(e) => setQty(Math.max(1, Number(e.target.value) || 1))}
                  className={formInput()}
                />
              </FormField>
              <FormField label="关联 SKU（可选）" hint={selectedProductName ? `已匹配商品：${selectedProductName}` : '支持从商品库模糊搜索，也可留空'}>
                <SkuFuzzyPicker
                  value={sku}
                  onChange={handleSkuChange}
                  onSelect={handleSkuSelect}
                  customerId={effectiveCustomerId}
                  placeholder="如有对应 SKU 可输入或搜索"
                />
              </FormField>
            </FormGrid>
            <FormField label="服务说明" required>
              <textarea
                value={serviceDescription}
                onChange={(e) => setServiceDescription(e.target.value)}
                placeholder="请详细描述所需增值服务内容与交付标准"
                className={formTextarea()}
              />
            </FormField>
          </div>
        )}
      </FormSection>

      <FormSection num={3} title="关联单据与补充附件（可选）">
        <div className="space-y-4">
          <FormGrid cols={2}>
            <FormField label="关联单据类型">
              <select value={refType} onChange={(e) => setRefType(e.target.value)} className={formSelect()}>
                <option value="">不关联</option>
                <option value="inbound">入库单</option>
                <option value="outbound">出库单</option>
                <option value="order">订单号</option>
              </select>
            </FormField>
            <FormField label="关联单号">
              <input
                value={refNo}
                onChange={(e) => setRefNo(e.target.value)}
                placeholder="如入库单号 / 出库单号 / 订单号"
                className={formInput()}
              />
            </FormField>
          </FormGrid>
          <FormField label="客户备注">
            <textarea
              value={customerRemark}
              onChange={(e) => setCustomerRemark(e.target.value)}
              placeholder="可选，补充说明截止时间、特殊注意事项等"
              className={formTextarea()}
            />
          </FormField>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-text-secondary">附件（可选，支持图片/PDF/文档，单个 ≤ 5MB）</label>
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-border bg-surface-muted/40 px-3 py-2 text-xs font-medium text-text-secondary hover:bg-surface-muted">
              <Upload className="h-3.5 w-3.5" />
              上传参考附件
              <input type="file" multiple accept={WORK_ORDER_ALLOWED_FILE_ACCEPT} className="hidden" onChange={(e) => handleAddFiles('extra', e)} />
            </label>
            {extraFiles.length > 0 && (
              <ul className="mt-2 space-y-1.5">
                {extraFiles.map((f, idx) => (
                  <li key={`${f.name}-${idx}`} className="flex items-center justify-between rounded-lg border border-border-light bg-white px-3 py-1.5 text-xs">
                    <span className="truncate">{f.name} ({(f.size / 1024).toFixed(1)} KB)</span>
                    <button
                      type="button"
                      onClick={() => setExtraFiles((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-red-500 hover:text-red-700"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </FormSection>

      <FormSection num={4} title="预估费用核算">
        {!serviceType || !warehouseCode ? (
          <p className="text-xs text-text-muted">选择「工单服务类型」与「仓库」后，将自动匹配您的生效收费模板并展示预估费用。</p>
        ) : estimating ? (
          <p className="text-xs text-text-muted">正在核算预估费用...</p>
        ) : estimateError ? (
          <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-semibold">无法提交工单：缺少生效定价</p>
              <p className="mt-1 text-xs">{estimateError}</p>
            </div>
          </div>
        ) : estimate ? (
          <div className="flex flex-col gap-3 rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-emerald-900">
                <Calculator className="h-4 w-4" />
                <span>收费模板：{estimate.templateName}（v{estimate.templateVersion}）</span>
              </div>
              <p className="text-xs text-emerald-800">
                计费方式：{estimate.billingModeLabel} · {estimate.formulaText}
              </p>
              <p className="text-[11px] text-emerald-700">
                注：最终费用以仓库处理完成时的实际数量及生效收费标准为准，提交后工单状态为「待处理」。
              </p>
            </div>
            <div className="text-right">
              <div className="text-xs text-emerald-700">预估费用</div>
              <div className="text-xl font-bold text-emerald-900">
                {estimate.isManualQuote ? '人工报价' : formatWorkOrderMoney(estimate.currency, estimate.amount)}
              </div>
            </div>
          </div>
        ) : null}
      </FormSection>

      <div className="flex items-center justify-end gap-3 pt-2">
        <Button type="button" variant="secondary" onClick={() => navigate('/work-orders')}>取消</Button>
        <Button
          type="submit"
          disabled={submitting || estimating || !estimate || Boolean(estimateError)}
        >
          <CheckCircle2 className="h-4 w-4" />
          {submitting ? '提交中...' : '确认提交工单'}
        </Button>
      </div>
    </form>
  )
}
