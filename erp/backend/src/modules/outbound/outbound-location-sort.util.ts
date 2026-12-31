/** 库位作业顺序：按库位编码自然排序，保证纸质拣货单与 PDA 任务一致。 */
export function compareLocationCode(a?: string | null, b?: string | null): number {
  return String(a || '').localeCompare(String(b || ''), 'en', { numeric: true, sensitivity: 'base' })
}

export function sortByLocationCode<T extends { locationCode?: string | null }>(rows: T[]): T[] {
  return [...rows].sort((left, right) => compareLocationCode(left.locationCode, right.locationCode))
}
