import type { Router } from 'vue-router'
import { safeInternalPath } from '../auth/internalRedirect'
import { reloadRecoveryPage } from './pageRecovery'

const STORAGE_KEY = 'erp.chunk.recovery.v1'
const COOLDOWN_MS = 15_000

const CHUNK_ERROR_PATTERN = /Failed to fetch dynamically imported module|Importing a module script failed|Unable to preload CSS|error loading dynamically imported module|ChunkLoadError|Loading chunk \d+ failed/i

export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return CHUNK_ERROR_PATTERN.test(text)
}

export function tryRecoverStaleChunk(
  targetPath: unknown,
  options: {
    now?: () => number
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
    openPage?: (path: string) => void
  } = {},
): boolean {
  const path = safeInternalPath(targetPath)
  const now = (options.now ?? Date.now)()
  const storage = options.storage !== undefined ? options.storage : (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
  const openPage = options.openPage ?? reloadRecoveryPage
  try {
    const raw = storage?.getItem(STORAGE_KEY)
    if (raw) {
      const prev = JSON.parse(raw) as { path?: string; at?: number }
      if (prev?.path === path && typeof prev.at === 'number' && now - prev.at < COOLDOWN_MS) {
        return false
      }
    }
    storage?.setItem(STORAGE_KEY, JSON.stringify({ path, at: now }))
  } catch {
    return false
  }
  try {
    openPage(path)
    return true
  } catch {
    return false
  }
}

export function installChunkRecovery(
  router: Router,
  win: Pick<Window, 'addEventListener' | 'removeEventListener' | 'location'> = window,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  openPage: (path: string) => void = reloadRecoveryPage,
) {
  const onPreloadError = (event: Event) => {
    const target = `${win.location.pathname}${win.location.search}${win.location.hash}`
    if (tryRecoverStaleChunk(target, { storage, openPage })) {
      event.preventDefault()
    }
  }
  const removeRouterError = router.onError((error, to) => {
    if (!isChunkLoadError(error)) return
    const target = to?.fullPath || `${win.location.pathname}${win.location.search}${win.location.hash}`
    tryRecoverStaleChunk(target, { storage, openPage })
  })
  win.addEventListener('vite:preloadError', onPreloadError)
  return () => {
    win.removeEventListener('vite:preloadError', onPreloadError)
    removeRouterError()
  }
}
