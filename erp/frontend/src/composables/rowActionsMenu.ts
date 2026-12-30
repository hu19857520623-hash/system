import { ref } from 'vue'

export type RowActionItem = {
  key: string
  label: string
  onClick?: () => void
  danger?: boolean
  disabled?: boolean
  disabledReason?: string
  hidden?: boolean
}

export const openRowActionsId = ref<string | number | null>(null)

export function visibleRowActions(items: RowActionItem[]) {
  const shown = items.filter(item => item.label && !item.hidden)
  return [
    ...shown.filter(item => !item.danger),
    ...shown.filter(item => item.danger),
  ]
}

export function hasEnabledRowAction(items: RowActionItem[]) {
  return visibleRowActions(items).some(item => !item.disabled && item.onClick)
}

export function placeRowActionsMenu(
  btn: { top: number; bottom: number; right: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
) {
  const gap = 4
  const spaceBelow = viewport.height - btn.bottom
  const spaceAbove = btn.top
  const openUp = spaceBelow < menu.height + gap && spaceAbove > spaceBelow
  const top = openUp
    ? Math.max(8, btn.top - menu.height - gap)
    : btn.bottom + gap
  const left = Math.max(8, Math.min(btn.right - menu.width, viewport.width - menu.width - 8))
  return { top, left, openUp }
}
