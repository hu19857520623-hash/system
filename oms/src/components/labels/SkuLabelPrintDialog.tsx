import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { getStoredAuthSession } from '../../api/client'
import {
  DEFAULT_SKU_LABEL_OPTIONS,
  SKU_LABEL_ENCODINGS,
  SKU_LABEL_INFOS,
  SKU_LABEL_SIZES,
  encodeSkuLabel,
  loadSkuLabelDefaults,
  saveSkuLabelDefaults,
  validateSkuLabelPrint,
  type SkuLabelItem,
  type SkuLabelPrintOptions,
} from '../../data/skuLabelPrint'
import { downloadConfiguredSkuLabelPdf, printConfiguredSkuLabels, renderSkuLabelPreview } from '../../data/skuLabelRender'
import { userFacingError } from '../../utils/userFacingError'

export function SkuLabelPrintDialog({ items, onClose, onDone }: {
  items: SkuLabelItem[]
  onClose: () => void
  onDone: (message: string) => void
}) {
  const userKey = getStoredAuthSession()?.user.id || 'anonymous'
  const [rows, setRows] = useState(() => items.map(item => ({ ...item, qty: 1, template: item.template || '默认' })))
  const [options, setOptions] = useState<SkuLabelPrintOptions>(() => loadSkuLabelDefaults(userKey))
  const [boxes, setBoxes] = useState<number[]>([])
  const [batchQty, setBatchQty] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const boxOptions = useMemo(() => [...new Set(items.map(item => item.boxNo).filter((box): box is number => Number(box) > 0))].sort((a, b) => a - b), [items])
  const visibleRows = boxes.length ? rows.filter(row => row.boxNo && boxes.includes(row.boxNo)) : rows
  const previewItem = visibleRows[0]
  const preview = previewItem ? renderSkuLabelPreview(previewItem, options) : ''

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !busy) onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const applyBatchQty = () => {
    if (!batchQty.trim()) return
    const qty = Number(batchQty)
    if (!Number.isInteger(qty) || qty <= 0) {
      setError('批量数量必须为正整数')
      return
    }
    setRows(current => current.map(row => ({ ...row, qty })))
    setError('')
  }

  const toggleEncoding = (id: SkuLabelPrintOptions['encodings'][number]) => {
    setOptions(current => ({
      ...current,
      encodings: current.encodings.includes(id) ? current.encodings.filter(item => item !== id) : [...current.encodings, id],
    }))
  }
  const toggleInfo = (id: SkuLabelPrintOptions['infos'][number]) => {
    setOptions(current => ({
      ...current,
      infos: current.infos.includes(id) ? current.infos.filter(item => item !== id) : [...current.infos, id],
    }))
  }

  const confirm = async () => {
    const message = validateSkuLabelPrint(visibleRows, options)
    if (message) { setError(message); return }
    setBusy(true)
    setError('')
    try {
      if (options.action === 'print' || options.action === 'printQr') await printConfiguredSkuLabels(visibleRows, options)
      else await downloadConfiguredSkuLabelPdf(visibleRows, options)
      onDone(options.action === 'print' || options.action === 'printQr' ? '已打开标签打印预览' : 'SKU 标签 PDF 已下载')
    } catch (err) {
      setError(userFacingError(err instanceof Error ? err.message : '标签生成失败，请重试'))
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/35 p-4">
      <section role="dialog" aria-modal="true" aria-label="打印产品条码" className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg bg-white shadow-xl">
        <header className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="text-base font-semibold">打印产品条码</h2>
          <button type="button" aria-label="关闭" className="text-xl leading-none text-slate-500" onClick={onClose}>×</button>
        </header>
        <div className="overflow-y-auto px-4 py-3 text-sm">
          {boxOptions.length > 0 && (
            <label className="mb-3 flex items-center gap-2">
              <span className="w-12 shrink-0">箱号:</span>
              <select multiple value={boxes.map(String)} onChange={event => setBoxes([...event.target.selectedOptions].map(option => Number(option.value)))} className="min-h-9 flex-1 rounded border border-slate-300 px-2">
                {boxOptions.map(box => <option key={box} value={box}>{box}</option>)}
              </select>
            </label>
          )}
          <div className="max-h-56 overflow-auto rounded border border-slate-200">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-50">
                <tr>
                  <th className="px-2 py-2">sku</th>
                  <th className="px-2 py-2">产品名称</th>
                  <th className="px-2 py-2">产品品类</th>
                  <th className="px-2 py-2">
                    <span className="mr-2">数量</span>
                    <input value={batchQty} onChange={event => setBatchQty(event.target.value)} onBlur={applyBatchQty} onKeyDown={event => { if (event.key === 'Enter') applyBatchQty() }} className="w-16 rounded border border-slate-300 px-1 py-0.5" />
                  </th>
                  <th className="px-2 py-2">SKU 模板</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map(row => (
                  <tr key={row.id} className="border-t border-slate-100">
                    <td className="px-2 py-2 font-mono">{row.sku}</td>
                    <td className="px-2 py-2">{row.name || '—'}</td>
                    <td className="px-2 py-2">{row.category || '—'}</td>
                    <td className="px-2 py-2">
                      <input type="number" min={1} value={row.qty} onChange={event => setRows(current => current.map(item => item.id === row.id ? { ...item, qty: Number(event.target.value) } : item))} className="w-20 rounded border border-slate-300 px-1 py-0.5" />
                    </td>
                    <td className="px-2 py-2">
                      <select value={row.template} onChange={event => setRows(current => current.map(item => item.id === row.id ? { ...item, template: event.target.value } : item))} className="rounded border border-slate-300 px-1 py-0.5">
                        <option>默认</option>
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="h-24" />
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">字体大小: <input type="number" value={options.fontSize} onChange={event => setOptions(current => ({ ...current, fontSize: Number(event.target.value) }))} className="w-16 rounded border border-slate-300 px-2 py-1" /></label>
            <span className="text-xs text-slate-500">打印编码字体大小(12 ~ 50)</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <span>操作类型:</span>
            {([['print', '打印'], ['exportPdf', '导出 PDF'], ['printQr', '二维码打印'], ['exportQr', '导出二维码']] as const).map(([id, label]) => (
              <label key={id} className="flex items-center gap-1"><input type="radio" checked={options.action === id} onChange={() => setOptions(current => ({ ...current, action: id }))} />{label}</label>
            ))}
            <button type="button" className="ml-auto rounded bg-slate-500 px-3 py-1 text-xs text-white" onClick={() => { saveSkuLabelDefaults(userKey, options); setError('') }}>将当前打印选项设为默认</button>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <span>打印尺寸:</span>
            {SKU_LABEL_SIZES.map(size => (
              <label key={size} className="flex items-center gap-1"><input type="radio" checked={options.size === size} onChange={() => setOptions(current => ({ ...current, size }))} />{size}</label>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <span>打印编码:</span>
            {SKU_LABEL_ENCODINGS.map(item => (
              <label key={item.id} className="flex items-center gap-1"><input type="checkbox" checked={options.encodings.includes(item.id)} onChange={() => toggleEncoding(item.id)} />{item.label}</label>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <span>产品信息链接:</span>
            {SKU_LABEL_INFOS.map(item => (
              <label key={item.id} className="flex items-center gap-1"><input type="checkbox" checked={options.infos.includes(item.id)} onChange={() => toggleInfo(item.id)} />{item.label}</label>
            ))}
          </div>
          <p className="mt-2 text-xs text-red-600">备注：SKU名称和打印条码数量,适合批量打印多个SKU条码使用</p>

          <div className="mt-4 grid gap-4 md:grid-cols-[1fr_220px]">
            <div className="flex min-h-28 items-center justify-center rounded border border-slate-200 bg-white p-3">
              {preview ? <img src={preview} alt={previewItem ? encodeSkuLabel(previewItem, options.encodings) : '标签预览'} className="max-h-28" /> : <span className="text-slate-400">暂无预览</span>}
            </div>
            <table className="h-fit w-full border border-slate-300 text-center text-xs">
              <thead><tr><th className="border border-slate-300 px-2 py-1">产品编码 尺寸</th><th className="border border-slate-300 px-2 py-1">产品编码 字符位数</th></tr></thead>
              <tbody>
                <tr><td className="border border-slate-300 px-2 py-1">50*30</td><td className="border border-slate-300 px-2 py-1">13 位</td></tr>
                <tr><td className="border border-slate-300 px-2 py-1">70*30</td><td className="border border-slate-300 px-2 py-1">15 位</td></tr>
                <tr><td className="border border-slate-300 px-2 py-1">100*30</td><td className="border border-slate-300 px-2 py-1">20 位</td></tr>
              </tbody>
            </table>
          </div>
          {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        </div>
        <footer className="flex justify-end gap-2 border-t border-slate-200 px-4 py-3">
          <button type="button" disabled={busy} onClick={() => void confirm()} className="rounded bg-sky-600 px-4 py-1.5 text-white disabled:opacity-50">确定(OK)</button>
          <button type="button" disabled={busy} onClick={onClose} className="rounded border border-slate-300 px-4 py-1.5">取消</button>
        </footer>
      </section>
    </div>,
    document.body,
  )
}

export { DEFAULT_SKU_LABEL_OPTIONS }
