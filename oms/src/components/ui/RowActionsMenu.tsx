import { ChevronDown } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export interface RowActionItem {
  label: string
  onClick: () => void
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
}

export function RowActionsMenu({
  items,
  label = '操作',
}: {
  items: RowActionItem[]
  label?: string
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const visibleItems = items.filter(item => item.label)

  useEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const rect = btnRef.current?.getBoundingClientRect()
      if (!rect) return
      const menuWidth = 148
      setPos({
        top: rect.bottom + 4,
        left: Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8)),
      })
    }
    updatePosition()
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onScroll = () => setOpen(false)
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [open, visibleItems.length])

  if (visibleItems.length === 0) return <span className="text-xs text-text-muted">—</span>

  return (
    <div className="inline-flex" onClick={e => e.stopPropagation()}>
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-text-primary shadow-xs ring-1 ring-border transition-all hover:bg-surface-muted active:scale-[0.98]"
      >
        {label}<ChevronDown className="h-3 w-3" />
      </button>
      {open && pos && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{ position: 'fixed', top: pos.top, left: pos.left, width: 148 }}
          className="z-50 rounded-lg border border-border-light bg-white py-1 shadow-lg"
        >
          {visibleItems.map(item => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => { setOpen(false); item.onClick() }}
              className={`flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs disabled:opacity-40 ${
                item.danger
                  ? 'text-red-600 hover:bg-red-50'
                  : 'text-text-secondary hover:bg-surface-muted hover:text-text-primary'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  )
}
