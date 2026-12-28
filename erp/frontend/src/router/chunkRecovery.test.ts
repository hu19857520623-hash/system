import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { installChunkRecovery, isChunkLoadError, tryRecoverStaleChunk } from './chunkRecovery'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
    removeItem: (k: string) => { map.delete(k) },
  }
}

const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

describe('发版后过期分包自动恢复', () => {
  it('识别常见动态分包与 CSS 预加载失败错误', () => {
    expect(isChunkLoadError(new Error('Failed to fetch dynamically imported module: https://erp.invalid/assets/ManagementLoopView-old.js'))).toBe(true)
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/ManagementLoopView-old.css'))).toBe(true)
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('普通业务报错'))).toBe(false)
  })

  it('同一目标路径在冷却时间内只自动重载一次，避免死循环', () => {
    const storage = memoryStorage()
    const open = vi.fn()
    let clock = 100_000
    expect(tryRecoverStaleChunk('/wms/capacity?warehouse=JHB', { now: () => clock, storage, openPage: open })).toBe(true)
    expect(open).toHaveBeenCalledExactlyOnceWith('/wms/capacity?warehouse=JHB')
    clock += 5_000
    expect(tryRecoverStaleChunk('/wms/capacity?warehouse=JHB', { now: () => clock, storage, openPage: open })).toBe(false)
    expect(open).toHaveBeenCalledTimes(1)
    clock += 20_000
    expect(tryRecoverStaleChunk('/wms/capacity?warehouse=JHB', { now: () => clock, storage, openPage: open })).toBe(true)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('路由动态分包加载失败时自动重载目标页面，非分包错误不触发重载', async () => {
    const Page = { render: () => null }
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/dashboard', component: Page },
        { path: '/wms/capacity', component: () => Promise.reject(new Error('Failed to fetch dynamically imported module')) },
        { path: '/other', component: () => Promise.reject(new Error('Unexpected runtime failure')) },
      ],
    })
    const listeners = new Map<string, (event: Event) => void>()
    const win = {
      location: { pathname: '/dashboard', search: '', hash: '' } as Location,
      addEventListener: (type: string, fn: (event: Event) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    }
    const open = vi.fn()
    disposers.push(installChunkRecovery(router, win as unknown as Window, memoryStorage(), open))
    await router.push('/dashboard')

    await expect(router.push('/other')).rejects.toThrow('Unexpected runtime failure')
    expect(open).not.toHaveBeenCalled()

    await expect(router.push('/wms/capacity')).rejects.toThrow('Failed to fetch')
    expect(open).toHaveBeenCalledExactlyOnceWith('/wms/capacity')
  })
})
