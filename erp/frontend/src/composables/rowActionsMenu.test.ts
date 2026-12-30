import { describe, expect, it } from 'vitest'
import { hasEnabledRowAction, placeRowActionsMenu, visibleRowActions } from './rowActionsMenu'

describe('行操作菜单规则', () => {
  it('隐藏无权限项，并把危险操作放到最后', () => {
    const items = visibleRowActions([
      { key: 'detail', label: '详情' },
      { key: 'delete', label: '删除入库单', danger: true },
      { key: 'secret', label: '内部操作', hidden: true },
      { key: 'print', label: '打印 SKU 标签' },
    ])
    expect(items.map(item => item.label)).toEqual(['详情', '打印 SKU 标签', '删除入库单'])
  })

  it('只有提示项时按钮不可点', () => {
    expect(hasEnabledRowAction([
      { key: 'scan', label: '待到仓扫描', disabled: true, disabledReason: '货物尚未到仓，请先完成到仓扫描' },
    ])).toBe(false)
    expect(hasEnabledRowAction([
      { key: 'detail', label: '详情', onClick: () => {} },
      { key: 'scan', label: '待到仓扫描', disabled: true },
    ])).toBe(true)
  })

  it('下方空间不够时改为向上展开', () => {
    const down = placeRowActionsMenu(
      { top: 80, bottom: 112, right: 300 },
      { width: 160, height: 180 },
      { width: 1200, height: 800 },
    )
    expect(down.openUp).toBe(false)
    expect(down.top).toBe(116)

    const up = placeRowActionsMenu(
      { top: 700, bottom: 732, right: 1180 },
      { width: 160, height: 180 },
      { width: 1200, height: 800 },
    )
    expect(up.openUp).toBe(true)
    expect(up.top).toBe(516)
    expect(up.left).toBe(1020)
  })
})
