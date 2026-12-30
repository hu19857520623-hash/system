import { toRaw } from 'vue'

/** Deep-clone plain data even after Vue has wrapped it in a reactive proxy. */
export function clonePlain<T>(value: T): T {
  return structuredClone(toRaw(value))
}
