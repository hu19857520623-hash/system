import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Search, X } from 'lucide-react'

export interface SearchableOption {
  value: string
  label: string
}

interface SearchableSelectProps {
  id?: string
  value: string
  onChange: (value: string) => void
  options: readonly SearchableOption[]
  placeholder?: string
  searchPlaceholder?: string
  clearable?: boolean
  disabled?: boolean
  className?: string
  'aria-describedby'?: string
}

interface MenuPos {
  top: number
  left: number
  width: number
  maxHeight: number
  openAbove: boolean
}

export default function SearchableSelect({
  id,
  value,
  onChange,
  options,
  placeholder = '请选择',
  searchPlaceholder = '搜索选项...',
  clearable = false,
  disabled = false,
  className = '',
  'aria-describedby': ariaDescribedBy,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [menuPos, setMenuPos] = useState<MenuPos | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const selected = useMemo(
    () => options.find((opt) => opt.value === value) || null,
    [options, value],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (opt) => opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q),
    )
  }, [options, query])

  const updateMenuPosition = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom - 12
    const spaceAbove = rect.top - 12
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow
    const available = openAbove ? spaceAbove : spaceBelow
    const maxHeight = Math.max(140, Math.min(280, available))
    setMenuPos({
      top: openAbove ? rect.top - 4 : rect.bottom + 4,
      left: rect.left,
      width: rect.width,
      maxHeight,
      openAbove,
    })
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null)
      return
    }
    updateMenuPosition()
  }, [open, updateMenuPosition])

  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onViewportChange = () => updateMenuPosition()
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [open, updateMenuPosition])

  const dropdown = open && menuPos && typeof document !== 'undefined'
    ? createPortal(
        <div
          ref={menuRef}
          style={{
            position: 'fixed',
            top: menuPos.top,
            left: menuPos.left,
            width: menuPos.width,
            transform: menuPos.openAbove ? 'translateY(-100%)' : undefined,
            zIndex: 9999,
          }}
          className="overflow-hidden rounded-lg border border-border bg-white shadow-xl"
        >
          <div className="flex items-center gap-2 border-b border-border-light px-2.5 py-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-text-muted" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={searchPlaceholder}
              className="w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
            />
          </div>
          <ul
            role="listbox"
            style={{ maxHeight: Math.max(100, menuPos.maxHeight - 40) }}
            className="overflow-y-auto py-1"
          >
            {filtered.length === 0 ? (
              <li className="px-3 py-2 text-center text-xs text-text-muted">无匹配选项</li>
            ) : (
              filtered.map((opt) => {
                const active = opt.value === value
                return (
                  <li key={opt.value} role="option" aria-selected={active}>
                    <button
                      type="button"
                      onClick={() => {
                        onChange(opt.value)
                        setOpen(false)
                      }}
                      className={`flex w-full items-center justify-between px-3 py-2 text-left text-sm transition-colors ${
                        active
                          ? 'bg-primary-50 font-medium text-primary-700'
                          : 'text-text-primary hover:bg-surface-muted'
                      }`}
                    >
                      <span className="truncate">{opt.label}</span>
                      {active && <Check className="h-4 w-4 shrink-0 text-primary-600" />}
                    </button>
                  </li>
                )
              })
            )}
          </ul>
        </div>,
        document.body,
      )
    : null

  return (
    <div ref={rootRef} className={`relative ${className}`} data-field-control="true">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-describedby={ariaDescribedBy}
        onClick={() => !disabled && setOpen((v) => !v)}
        className={`flex w-full items-center justify-between gap-2 rounded-lg border bg-white px-3 py-2.5 text-left text-sm transition-colors focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-500/20 ${
          open ? 'border-primary-500 ring-2 ring-primary-500/20' : 'border-border'
        } ${disabled ? 'cursor-not-allowed bg-surface-muted opacity-60' : 'cursor-pointer hover:border-slate-300'}`}
      >
        <span className={selected ? 'truncate text-text-primary' : 'truncate text-text-muted'}>
          {selected ? selected.label : placeholder}
        </span>
        <span className="flex shrink-0 items-center gap-1 text-text-muted">
          {clearable && value && !disabled && (
            <span
              role="button"
              tabIndex={-1}
              aria-label="清除"
              onClick={(e) => {
                e.stopPropagation()
                onChange('')
                setOpen(false)
              }}
              className="rounded p-0.5 hover:bg-surface-muted hover:text-text-primary"
            >
              <X className="h-3.5 w-3.5" />
            </span>
          )}
          <ChevronDown className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} />
        </span>
      </button>
      {dropdown}
    </div>
  )
}
