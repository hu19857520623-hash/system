import { useEffect, useMemo, useState } from 'react'

export const DEFAULT_LIST_PAGE_SIZE = 20
export const LIST_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const

export function clampPageSize(size: number) {
  if (!Number.isFinite(size) || size <= 0) return DEFAULT_LIST_PAGE_SIZE
  const allowed = LIST_PAGE_SIZE_OPTIONS as readonly number[]
  if (allowed.includes(size)) return size
  return Math.min(100, Math.max(1, Math.floor(size)))
}

export function useListPagination<T>(items: T[], resetDeps: unknown[] = []) {
  const [page, setPage] = useState(1)
  const [pageSizeState, setPageSizeState] = useState(DEFAULT_LIST_PAGE_SIZE)
  const pageSize = clampPageSize(pageSizeState)
  const resetKey = JSON.stringify(resetDeps)
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize) || 1)
  const safePage = Math.min(Math.max(1, page), totalPages)

  useEffect(() => {
    setPage(1)
  }, [resetKey, pageSize])

  useEffect(() => {
    if (page !== safePage) setPage(safePage)
  }, [page, safePage])

  const paged = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return items.slice(start, start + pageSize)
  }, [items, safePage, pageSize])

  return {
    page: safePage,
    pageSize,
    totalPages,
    paged,
    setPage,
    setPageSize: (size: number) => {
      setPageSizeState(clampPageSize(size))
      setPage(1)
    },
  }
}
