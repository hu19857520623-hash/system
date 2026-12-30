<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import {
  hasEnabledRowAction,
  openRowActionsId,
  placeRowActionsMenu,
  visibleRowActions,
  type RowActionItem,
} from '@/composables/rowActionsMenu'

const props = defineProps<{
  rowId: string | number
  items: RowActionItem[]
}>()

const btnRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)
const pos = ref<{ top: number; left: number; openUp: boolean } | null>(null)
const activeIndex = ref(0)

const visibleItems = computed(() => visibleRowActions(props.items))
const canOpen = computed(() => hasEnabledRowAction(props.items))
const open = computed(() => openRowActionsId.value === props.rowId)
const firstDangerIndex = computed(() => visibleItems.value.findIndex(item => item.danger))

function close() {
  if (openRowActionsId.value === props.rowId) openRowActionsId.value = null
  pos.value = null
}

function enabledIndexes() {
  return visibleItems.value
    .map((item, index) => (!item.disabled && item.onClick ? index : -1))
    .filter(index => index >= 0)
}

async function updatePosition() {
  const btn = btnRef.value
  const menu = menuRef.value
  if (!btn || !menu) return
  const rect = btn.getBoundingClientRect()
  pos.value = placeRowActionsMenu(
    rect,
    { width: menu.offsetWidth, height: menu.offsetHeight },
    { width: window.innerWidth, height: window.innerHeight },
  )
}

async function openMenu() {
  if (!canOpen.value) return
  openRowActionsId.value = props.rowId
  activeIndex.value = enabledIndexes()[0] ?? 0
  await nextTick()
  await updatePosition()
  menuRef.value?.focus()
}

function toggle() {
  if (!canOpen.value) return
  if (open.value) close()
  else void openMenu()
}

function runItem(item: RowActionItem) {
  if (item.disabled || !item.onClick) return
  close()
  item.onClick()
}

function onPointerDown(event: PointerEvent) {
  const target = event.target as Node
  if (btnRef.value?.contains(target) || menuRef.value?.contains(target)) return
  close()
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
    btnRef.value?.focus()
    return
  }
  const indexes = enabledIndexes()
  if (!indexes.length) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const current = indexes.indexOf(activeIndex.value)
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const next = current < 0 ? 0 : (current + delta + indexes.length) % indexes.length
    activeIndex.value = indexes[next]
    return
  }
  if (event.key === 'Enter' || event.key === ' ') {
    const item = visibleItems.value[activeIndex.value]
    if (!item) return
    event.preventDefault()
    runItem(item)
  }
}

function onScrollOrResize() {
  if (open.value) close()
}

watch(open, async (isOpen) => {
  if (isOpen) {
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeydown)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
    await nextTick()
    await updatePosition()
    return
  }
  document.removeEventListener('pointerdown', onPointerDown)
  document.removeEventListener('keydown', onKeydown)
  window.removeEventListener('scroll', onScrollOrResize, true)
  window.removeEventListener('resize', onScrollOrResize)
})

onBeforeUnmount(() => {
  close()
  document.removeEventListener('pointerdown', onPointerDown)
  document.removeEventListener('keydown', onKeydown)
  window.removeEventListener('scroll', onScrollOrResize, true)
  window.removeEventListener('resize', onScrollOrResize)
})
</script>

<template>
  <div class="row-actions" @click.stop>
    <button
      ref="btnRef"
      type="button"
      class="row-actions-trigger"
      :class="{ 'is-open': open, 'is-disabled': !canOpen }"
      :disabled="!canOpen"
      :title="canOpen ? '操作' : '当前没有可执行操作'"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click="toggle"
    >
      操作
      <span class="row-actions-caret" aria-hidden="true">▾</span>
    </button>
    <Teleport to="body">
      <div
        v-if="open"
        ref="menuRef"
        class="row-actions-menu"
        :class="{ 'is-up': pos?.openUp }"
        role="menu"
        tabindex="-1"
        :style="pos ? { top: `${pos.top}px`, left: `${pos.left}px` } : { visibility: 'hidden' }"
      >
        <template v-for="(item, index) in visibleItems" :key="item.key">
          <div v-if="item.danger && index === firstDangerIndex" class="row-actions-divider" />
          <button
            type="button"
            class="row-actions-item"
            :class="{
              'is-danger': item.danger,
              'is-disabled': item.disabled,
              'is-active': index === activeIndex,
            }"
            role="menuitem"
            :disabled="item.disabled || !item.onClick"
            :title="item.disabled ? (item.disabledReason || item.label) : item.label"
            @mouseenter="activeIndex = index"
            @click="runItem(item)"
          >
            <span class="row-actions-label">{{ item.label }}</span>
            <span v-if="item.disabled && item.disabledReason" class="row-actions-reason">{{ item.disabledReason }}</span>
          </button>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.row-actions {
  display: inline-flex;
  justify-content: flex-end;
}
.row-actions-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 68px;
  min-height: 32px;
  padding: 4px 10px;
  border: 1px solid rgba(79, 70, 229, 0.28);
  border-radius: 6px;
  background: #fff;
  color: #4f46e5;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.row-actions-trigger:hover,
.row-actions-trigger.is-open {
  background: #eef2ff;
}
.row-actions-trigger:focus-visible {
  outline: 2px solid rgba(79, 70, 229, 0.45);
  outline-offset: 2px;
}
.row-actions-trigger.is-disabled {
  color: #94a3b8;
  border-color: #e2e8f0;
  background: #f8fafc;
  cursor: not-allowed;
}
.row-actions-caret {
  font-size: 11px;
  line-height: 1;
}
@media (pointer: coarse), (max-width: 768px) {
  .row-actions-trigger {
    min-width: 76px;
    min-height: 44px;
    padding: 8px 12px;
  }
}
</style>

<style>
.row-actions-menu {
  position: fixed;
  z-index: 3100;
  min-width: 148px;
  max-width: min(320px, calc(100vw - 16px));
  padding: 6px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 12px 28px rgba(15, 23, 42, 0.14);
}
.row-actions-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  width: 100%;
  min-height: 36px;
  padding: 7px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #334155;
  text-align: left;
  cursor: pointer;
}
.row-actions-item:hover,
.row-actions-item.is-active {
  background: #f1f5ff;
  color: #1e1b4b;
}
.row-actions-item.is-danger {
  color: #dc2626;
}
.row-actions-item.is-danger:hover,
.row-actions-item.is-danger.is-active {
  background: #fef2f2;
}
.row-actions-item.is-disabled,
.row-actions-item:disabled {
  color: #94a3b8;
  cursor: not-allowed;
  background: transparent;
}
.row-actions-label {
  font-size: 13px;
  line-height: 1.3;
  white-space: nowrap;
}
.row-actions-reason {
  margin-top: 2px;
  color: #94a3b8;
  font-size: 11px;
  line-height: 1.3;
  white-space: normal;
}
.row-actions-divider {
  height: 1px;
  margin: 4px 6px;
  background: #e2e8f0;
}
@media (pointer: coarse), (max-width: 768px) {
  .row-actions-item {
    min-height: 44px;
    padding: 10px 12px;
  }
}
</style>
