<script setup lang="ts">
import { userFacingError } from '@erp/shared/user-facing-error'

import { useAppStore } from '@/stores/app'
import { useRouter } from 'vue-router'
import { ref, computed, watch } from 'vue'
import { getAccessToken } from '@/auth/tokenStore'
import { useScopedDashboardRead } from '@/features/dashboard/scopedRead'
import { useAnnouncementPublish } from '@/features/dashboard/announcementPublish'
import { ElMessage } from 'element-plus'
import { dashboardApi, announcementApi } from '@/api/client.js'
import { fmtTime } from '@/api/mappers.ts'
import MetricCard from '@/components/ui/MetricCard.vue'
import DashboardTrendChart from '@/components/ui/DashboardTrendChart.vue'
import {
  DASHBOARD_KPI_LABELS,
  DASHBOARD_KPI_PERM_MAP,
  DASHBOARD_PIPELINE_DOMESTIC_PERM,
  DASHBOARD_PIPELINE_OVERSEAS_PERM,
  DASHBOARD_TRENDS_PERM,
  type DashboardKpiKey,
} from '@erp/shared/dashboard-widgets'

const app = useAppStore()
const router = useRouter()
const greetName = computed(() => {
  const h = new Date().getHours()
  const time = h < 12 ? '上午好' : h < 18 ? '下午好' : '晚上好'
  return `${time}，${app.currentAccount.name}`
})

const showTrendChart = computed(() => app.hasPerm(DASHBOARD_TRENDS_PERM))
const showPipelineDomestic = computed(() => app.hasPerm(DASHBOARD_PIPELINE_DOMESTIC_PERM))
const showPipelineOverseas = computed(() => app.hasPerm(DASHBOARD_PIPELINE_OVERSEAS_PERM))
const showPipelineSection = computed(() => showPipelineDomestic.value || showPipelineOverseas.value)

const quickEntries = ref([
  { id: 'leads_pool', icon: 'leads_pool', label: '线索池' },
  { id: 'leads_mine', icon: 'leads_mine', label: '我的线索' },
  { id: 'leads_follow', icon: 'leads_follow', label: '待跟进' },
  { id: 'products', icon: 'products', label: '商品主数据' },
  { id: 'purchase', icon: 'purchase', label: '采购订单' },
  { id: 'create_inbound', icon: 'inbound', label: '发运海外仓' },
  { id: 'inbound_arrival', icon: 'inbound_arrival', label: '到仓扫描' },
  { id: 'inbound', icon: 'inbound', label: '入库单管理' },
  { id: 'inbound_putaway', icon: 'inbound_putaway', label: '入库上架' },
  { id: 'outbound', icon: 'outbound', label: '出库作业' },
  { id: 'billing', icon: 'billing', label: '仓库作业费用明细' },
])

const publishDialogVisible = ref(false)
const publishSaving = ref(false)
const newAnnouncement = ref({
  title: '',
  category: '系统',
  text: '',
  targetChannel: 'erp' as 'erp' | 'oms',
  publishMode: 'immediate' as 'immediate' | 'scheduled',
  scheduledAt: '',
  durationMode: 'forever' as 'forever' | 'custom',
  expiresAt: '',
})

const TARGET_LABEL: Record<string, string> = {
  erp: '内部 ERP',
  oms: 'OMS',
}

function mapAnnouncementRow(a: any, phase: 'active' | 'scheduled' | 'expired' = 'active') {
  const publishedAt = a.publishedAt || null
  const scheduledAt = a.scheduledAt || null
  const expiresAt = a.expiresAt || null
  const displayTime = publishedAt || scheduledAt || a.createdAt
  return {
    id: String(a.id),
    title: a.title,
    category: a.category || '系统',
    targetChannel: a.targetChannel === 'oms' ? 'oms' : 'erp',
    status: a.status || 'published',
    time: fmtTime(displayTime).split(' ')[0],
    text: a.content,
    scheduledAt,
    expiresAt,
    publishedAt,
    updatedAt: a.updatedAt,
    displayPhase: phase,
  } as const
}

function buildAnnouncementPayload(form: {
  title: string
  category: string
  text: string
  targetChannel: 'erp' | 'oms'
  publishMode: 'immediate' | 'scheduled'
  scheduledAt: string
  durationMode: 'forever' | 'custom'
  expiresAt: string
}) {
  const payload: Record<string, unknown> = {
    title: form.title,
    category: form.category,
    content: form.text,
    targetChannel: form.targetChannel,
    status: 'published',
    publishMode: form.publishMode,
  }
  if (form.publishMode === 'scheduled') {
    if (!form.scheduledAt) throw new Error('请选择计划发布时间')
    payload.scheduledAt = form.scheduledAt
  } else {
    payload.scheduledAt = null
  }
  if (form.durationMode === 'custom') {
    if (!form.expiresAt) throw new Error('请选择公告结束时间')
    payload.expiresAt = form.expiresAt
  } else {
    payload.expiresAt = null
  }
  return payload
}

function announcementScheduleHint(ann: { displayPhase: string; scheduledAt?: string | null; expiresAt?: string | null }) {
  const parts: string[] = []
  if (ann.displayPhase === 'scheduled' && ann.scheduledAt) {
    parts.push(`计划发布：${fmtTime(ann.scheduledAt)}`)
  }
  if (ann.expiresAt) {
    parts.push(`有效期至：${fmtTime(ann.expiresAt)}`)
  }
  return parts.join(' · ')
}

function readScope(permission = 'dashboard.view') {
  const user = app.authenticatedUser, token = getAccessToken()
  if (!user || !token || !app.hasPerm(permission)) return null
  return JSON.stringify([token, user.id, user.roleCode, user.workstation, [...app.currentPermSet].sort()])
}

const dashboardRead = useScopedDashboardRead(readScope, async () => {
  const [stats, anns, scheduledRes, notif] = await Promise.all([
    dashboardApi.stats(), dashboardApi.announcements(),
    app.hasPerm('announcement.manage')
      ? announcementApi.list({ status: 'scheduled', targetChannel: 'erp', pageSize: 20 })
      : Promise.resolve({ items: [] }),
    dashboardApi.notifications(),
  ])
  return { stats, anns, scheduledRes, notif }
}, '工作台')
const trendRead = useScopedDashboardRead(() => readScope(DASHBOARD_TRENDS_PERM), () => dashboardApi.trends(7), '收货趋势')
const { loading, error: dashboardError, lastRead: lastDashboardRead, refresh: loadDashboard } = dashboardRead
const { loading: trendLoading, error: trendError, refresh: loadTrends } = trendRead
const trendSeries = computed(() => trendRead.data.value?.series ?? [])
const kpis = computed(() => {
  const stats = dashboardRead.data.value?.stats
  return stats ? (Object.keys(DASHBOARD_KPI_PERM_MAP) as DashboardKpiKey[])
    .filter(key => stats[key] != null && app.hasPerm(DASHBOARD_KPI_PERM_MAP[key]))
    .map(key => ({ key, value: String(stats[key]), label: DASHBOARD_KPI_LABELS[key],
      tone: key === 'syncFailed' && stats[key] ? 'warn' : ['pendingPo', 'pendingAudit'].includes(key) && stats[key] ? 'warn' : '',
    })) : []
})
const visibleKpis = kpis
const pipelineDomestic = computed(() => {
  const snapshot = dashboardRead.data.value
  if (!snapshot || !showPipelineDomestic.value) return []
  const { stats, notif } = snapshot, badge = notif.badges || {}
  return [
    { label: '选品审核', count: `${stats.pendingAudit ?? 0} 待审`, cls: stats.pendingAudit ? 'warn' : '' },
    { label: '采购审核', count: `${stats.pendingPo ?? 0} PO`, cls: stats.pendingPo ? 'warn' : '' },
    { label: '中转仓收货', count: `${badge.logistics_wh ?? 0} PO`, cls: badge.logistics_wh ? 'warn' : '' },
  ]
})
const pipelineOverseas = computed(() => {
  const snapshot = dashboardRead.data.value
  if (!snapshot || !showPipelineOverseas.value) return []
  const badge = snapshot.notif.badges || {}
  return [
    { label: '在途待扫描', count: `${badge.inbound_in_transit ?? 0} 单`, cls: badge.inbound_in_transit ? 'warn' : '' },
    { label: '已到仓待收', count: `${badge.inbound_arrived ?? 0} 单`, cls: badge.inbound_arrived ? 'warn' : '' },
    { label: '待上架', count: `${badge.inbound_putaway ?? 0} 单`, cls: badge.inbound_putaway ? 'warn' : '' },
    { label: '待出库', count: `${badge.outbound ?? 0} 单`, cls: badge.outbound ? 'warn' : '' },
  ]
})
const todos = computed(() => {
  const snapshot = dashboardRead.data.value
  if (!snapshot) return []
  const rows = (snapshot.notif.items || [])
    .filter((item: any) => item.count > 0 && app.canViewScreen(item.screenId)).slice(0, 6)
    .map((item: any) => ({
      title: item.title,
      desc: `${item.count} 项待处理`,
      screen: item.screenId === 'logistics_wh' && app.canViewScreen('logistics_pending_pos')
        ? 'logistics_pending_pos'
        : item.screenId,
    }))
  return rows.length ? rows : [{ title: '暂无待办', desc: '当前没有需要处理的事项', screen: 'dashboard' }]
})
const announcements = computed(() => {
  const snapshot = dashboardRead.data.value
  if (!snapshot) return []
  const active = (snapshot.anns || []).map((a: any) => mapAnnouncementRow(a, 'active'))
  const scheduled = app.hasPerm('announcement.manage')
    ? (snapshot.scheduledRes?.items || []).map((a: any) => mapAnnouncementRow(a, 'scheduled')) : []
  return [...scheduled, ...active]
})

const publication = useAnnouncementPublish({
  actor: () => String(app.authenticatedUser?.id || ''), scope: () => readScope('announcement.manage'), storage: localStorage,
  request: (mode, attempt) => mode === 'check' ? announcementApi.request(attempt.requestId)
    : mode === 'cancel' ? announcementApi.cancelRequest(attempt.requestId)
      : announcementApi.create({ ...attempt.payload, clientRequestId: attempt.requestId }),
  applied: async () => { publishDialogVisible.value = false; await loadDashboard() },
})
const { pending: pendingPublication, busy: publicationBusy, feedback: publicationFeedback, blocked: publicationBlocked } = publication

function openPublishDialog() {
  if (!readScope('announcement.manage')) { ElMessage.warning('公告管理权限已更新，请重新核对权限'); return }
  if (pendingPublication.value || publicationBlocked.value) { publishDialogVisible.value = true; return }
  newAnnouncement.value = {
    title: '',
    category: '系统',
    text: '',
    targetChannel: 'erp',
    publishMode: 'immediate',
    scheduledAt: '',
    durationMode: 'forever',
    expiresAt: '',
  }
  publishDialogVisible.value = true
}

async function publishAnnouncement() {
  if (publishSaving.value) return
  const owner = readScope('announcement.manage')
  if (!owner) { ElMessage.warning('公告管理权限已更新，请重新核对权限'); return }
  if (!newAnnouncement.value.title || !newAnnouncement.value.text) {
    ElMessage.warning('请填写公告标题和正文')
    return
  }
  publishSaving.value = true
  try {
    const payload = buildAnnouncementPayload(newAnnouncement.value)
    await publication.start(payload)
  } catch (e: any) {
    if (owner === readScope('announcement.manage')) ElMessage.error(userFacingError(e?.message || '发布失败'))
  } finally {
    if (owner === readScope('announcement.manage')) publishSaving.value = false
  }
}

const editDialogVisible = ref(false)
const editSaving = ref(false)
const editingAnnouncement = ref<any>(null)
const editFeedback = ref('')
const editReloading = ref(false)

function editAnnouncement(ann: any) {
  if (!readScope('announcement.manage')) { ElMessage.warning('公告管理权限已更新，请重新核对权限'); return }
  editFeedback.value = ''
  editingAnnouncement.value = {
    ...ann,
    publishMode: ann.displayPhase === 'scheduled' || ann.status === 'scheduled' ? 'scheduled' : 'immediate',
    scheduledAt: ann.scheduledAt || '',
    durationMode: ann.expiresAt ? 'custom' : 'forever',
    expiresAt: ann.expiresAt || '',
  }
  editDialogVisible.value = true
}

async function saveAnnouncement() {
  if (editSaving.value || editReloading.value) return
  const owner = readScope('announcement.manage')
  if (!owner) { ElMessage.warning('公告管理权限已更新，请重新核对权限'); return }
  if (!editingAnnouncement.value) return
  editSaving.value = true; editFeedback.value = ''
  try {
    const payload = buildAnnouncementPayload(editingAnnouncement.value)
    await announcementApi.update(editingAnnouncement.value.id, { ...payload, expectedUpdatedAt: editingAnnouncement.value.updatedAt })
    if (owner !== readScope('announcement.manage')) return
    editDialogVisible.value = false
    ElMessage.success('公告已更新')
    await loadDashboard()
  } catch (e: any) {
    if (owner === readScope('announcement.manage')) {
      editFeedback.value = `${userFacingError(e?.message || '保存失败')} 输入已保留；结果尚未核实时请重新加载最新公告后核对，或取消返回工作台。`
    }
  } finally {
    if (owner === readScope('announcement.manage')) editSaving.value = false
  }
}

async function reloadEditingAnnouncement() {
  const owner = readScope('announcement.manage'), id = editingAnnouncement.value?.id
  if (!owner || !id || editSaving.value || editReloading.value) return
  editReloading.value = true
  try {
    const row = await announcementApi.detail(id)
    if (owner !== readScope('announcement.manage') || id !== editingAnnouncement.value?.id) return
    editAnnouncement(mapAnnouncementRow(row, row.status === 'scheduled' ? 'scheduled' : 'active'))
    editFeedback.value = '已加载最新公告，请重新核对内容和发布方式后继续保存。'
  } catch (e) {
    if (owner === readScope('announcement.manage')) editFeedback.value = `最新公告读取失败。${userFacingError(e)} 原输入已保留，请重试或取消返回。`
  } finally { if (owner === readScope('announcement.manage')) editReloading.value = false }
}

async function deleteAnnouncement(ann: { id: string }) {
  const owner = readScope('announcement.manage')
  if (!owner) { ElMessage.warning('公告管理权限已更新，请重新核对权限'); return }
  try {
    await announcementApi.remove(ann.id)
    if (owner !== readScope('announcement.manage')) return
    ElMessage.success('公告已删除')
    await loadDashboard()
  } catch (e: any) {
    if (owner === readScope('announcement.manage')) ElMessage.error(userFacingError(e?.message || '删除失败'))
  }
}

const ICONS: Record<string, string> = {
  leads_pool: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  leads_mine: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M9 12h6M9 16h6"/></svg>',
  leads_follow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
  products: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M21 8.5 12 3 3 8.5v7L12 21l9-5.5v-7z"/><path d="M3 8.5 12 14l9-5.5M12 14v7"/></svg>',
  purchase: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M9 5H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4"/><path d="M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v0a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2z"/><path d="M9 12h6M9 16h4"/></svg>',
  inbound_arrival: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M3 7h18"/><path d="M5 7V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2"/><path d="M7 11h.01M7 15h.01M11 11h.01M11 15h.01M15 11h.01M15 15h.01"/><path d="M5 7v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7"/></svg>',
  inbound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M12 21V9"/><path d="m7 14 5 5 5-5"/><path d="M5 3h14"/></svg>',
  create_inbound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M12 18v-6M9 15h6"/></svg>',
  inbound_putaway: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M4 19h16"/><path d="m4 15 4-4 4 4 8-8 4 4"/><path d="M4 11V5h16v6"/></svg>',
  outbound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>',
  billing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/><path d="M6 15h4"/></svg>',
}

function navigateTo(id: string) {
  if (!app.canViewScreen(id)) { ElMessage.warning('该入口权限已更新，请选择当前可用的功能'); return }
  const path = app.navRouteMap[id]
  if (path) void router.push(path).catch(e => ElMessage.error(userFacingError(e)))
}

watch(readScope, () => {
  publishDialogVisible.value = false; editDialogVisible.value = false
  editingAnnouncement.value = null
  newAnnouncement.value = { title: '', category: '系统', text: '', targetChannel: 'erp', publishMode: 'immediate', scheduledAt: '', durationMode: 'forever', expiresAt: '' }
  publishSaving.value = false; editSaving.value = false
  editReloading.value = false; editFeedback.value = ''
}, { flush: 'sync' })
</script>

<template>
  <div v-loading="loading" class="dashboard">
    <div class="greeting-card">
      <div class="greeting-copy">
        <span class="hero-eyebrow">OPERATIONS COMMAND CENTER</span>
        <h3>{{ greetName }}</h3>
        <p>Takealot 南非海外仓经营系统 · JHB 仓运营中</p>
      </div>
      <div class="hero-status">
        <span class="hero-status-dot"></span>
        <span>{{ loading ? '正在读取工作台数据' : dashboardError ? '数据读取未完成' : lastDashboardRead ? `最近读取 ${lastDashboardRead}` : '尚未读取工作台数据' }}</span>
      </div>
    </div>

    <el-alert v-if="dashboardError" :title="dashboardError" type="warning" :closable="false"><el-button :loading="loading" @click="loadDashboard">重新读取工作台</el-button></el-alert>
    <el-alert v-if="publicationFeedback && app.hasPerm('announcement.manage')" :title="publicationFeedback" type="info" :closable="false">
      <template v-if="pendingPublication">
        <p>原公告：{{ pendingPublication.payload.title }}</p>
        <el-button :disabled="publicationBusy" @click="publication.run('check')">核对原发布结果</el-button>
        <el-button v-if="!pendingPublication.stale" :disabled="publicationBusy" @click="publication.run('submit')">继续原公告发布</el-button>
        <el-button :disabled="publicationBusy" @click="publication.run('cancel')">取消原发布请求</el-button>
      </template>
    </el-alert>
    <div v-if="visibleKpis.length" class="kpi-strip">
      <MetricCard
        v-for="(kpi, index) in visibleKpis"
        :key="kpi.key"
        :value="kpi.value"
        :label="kpi.label"
        :tone="kpi.tone"
        :index="index"
      />
    </div>

    <el-alert v-if="showTrendChart && trendError" :title="trendError" type="warning" :closable="false"><el-button :loading="trendLoading" @click="loadTrends">重新读取收货趋势</el-button></el-alert>
    <DashboardTrendChart v-if="showTrendChart" :series="trendSeries" :loading="trendLoading" />

    <div class="section-title">快捷入口</div>
    <div class="quick-grid">
      <div
        v-for="entry in quickEntries"
        v-show="app.canViewScreen(entry.id)"
        :key="entry.id"
        class="quick-entry"
        @click="navigateTo(entry.id)"
      >
        <span class="nav-ico" v-html="ICONS[entry.id]"></span>
        <span>{{ entry.label }}</span>
      </div>
    </div>

    <div v-if="showPipelineSection" class="section-title">业务流水线</div>
    <div v-if="showPipelineSection" class="pipeline-grid">
      <div v-if="showPipelineDomestic" class="pipeline-block">
        <div class="pipeline-block-head">
          <span class="pipeline-block-title">国内供应链</span>
          <span class="pipeline-block-desc">选品 → 实际采购同步成本 → 中转仓</span>
        </div>
        <div class="pipeline-card">
          <div class="pipeline-steps">
            <div v-for="step in pipelineDomestic" :key="step.label" class="pipe-step">
              <div class="pipe-dot" :class="step.cls">{{ step.count }}</div>
              <div class="pipe-label">{{ step.label }}</div>
            </div>
          </div>
        </div>
      </div>
      <div v-if="showPipelineOverseas" class="pipeline-block">
        <div class="pipeline-block-head">
          <span class="pipeline-block-title">海外仓作业</span>
          <span class="pipeline-block-desc">发运 → 海运回传 → 定价 → OMS</span>
        </div>
        <div class="pipeline-card">
          <div class="pipeline-steps">
            <div v-for="step in pipelineOverseas" :key="step.label" class="pipe-step">
              <div class="pipe-dot" :class="step.cls">{{ step.count }}</div>
              <div class="pipe-label">{{ step.label }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-header">待办事项</div>
        <div class="card-body">
          <div
            v-for="todo in todos"
            :key="todo.title"
            class="todo-item"
            :class="{ muted: todo.screen === 'dashboard' }"
            @click="todo.screen !== 'dashboard' && navigateTo(todo.screen)"
          >
            <div class="todo-title">{{ todo.title }}</div>
            <div class="todo-desc">{{ todo.desc }}</div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          系统公告
          <el-button v-if="app.hasPerm('announcement.manage')" type="primary" size="small" @click="openPublishDialog">发布公告</el-button>
        </div>
        <div class="card-body">
          <el-empty v-if="!announcements.length" description="暂无公告" :image-size="48" />
          <div v-for="ann in announcements" :key="ann.id" class="announce-item" :class="{ 'announce-item--scheduled': ann.displayPhase === 'scheduled' }">
            <div class="announce-head">
              <span class="announce-title">{{ ann.title }}</span>
              <el-tag size="small" type="info">{{ ann.category }}</el-tag>
              <el-tag v-if="ann.displayPhase === 'scheduled'" size="small" type="warning">待发布</el-tag>
              <el-tag size="small" :type="ann.targetChannel === 'oms' ? 'warning' : 'success'">{{ TARGET_LABEL[ann.targetChannel] }}</el-tag>
              <span class="announce-time">{{ ann.time }}</span>
              <span v-if="app.hasPerm('announcement.manage')" class="announce-actions">
                <el-button link type="primary" size="small" @click="editAnnouncement(ann)">编辑</el-button>
                <el-button link type="danger" size="small" @click="deleteAnnouncement(ann)">删除</el-button>
              </span>
            </div>
            <div v-if="announcementScheduleHint(ann)" class="announce-meta">{{ announcementScheduleHint(ann) }}</div>
            <div class="announce-text">{{ ann.text }}</div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <el-dialog v-model="publishDialogVisible" title="发布系统公告" width="520px">
    <p v-if="pendingPublication || publicationBlocked">{{ publicationFeedback }} 可返回工作台使用原发布核对入口。</p>
    <el-form v-else label-width="88px" :disabled="publicationBusy">
      <el-form-item label="发布至" required>
        <el-radio-group v-model="newAnnouncement.targetChannel">
          <el-radio value="erp">内部 ERP</el-radio>
          <el-radio value="oms">OMS</el-radio>
        </el-radio-group>
        <div class="field-hint">
          {{ newAnnouncement.targetChannel === 'oms'
            ? '推送至 OMS，不在本工作台展示；记录写入同步日志。'
            : '发布至本系统工作台「系统公告」区域。' }}
        </div>
      </el-form-item>
      <el-form-item label="公告标题">
        <el-input v-model="newAnnouncement.title" maxlength="30" placeholder="例如：JHB 仓盘点通知" />
      </el-form-item>
      <el-form-item label="公告分类">
        <el-select v-model="newAnnouncement.category" style="width:100%">
          <el-option label="系统" value="系统" />
          <el-option label="运营" value="运营" />
          <el-option label="仓库" value="仓库" />
          <el-option label="财务" value="财务" />
        </el-select>
      </el-form-item>
      <el-form-item label="公告正文">
        <el-input v-model="newAnnouncement.text" type="textarea" :rows="4" maxlength="300" placeholder="请填写公告内容、影响范围和时间安排" show-word-limit />
      </el-form-item>
      <el-form-item label="发布时间">
        <el-radio-group v-model="newAnnouncement.publishMode">
          <el-radio value="immediate">立即发布</el-radio>
          <el-radio value="scheduled">定时发布</el-radio>
        </el-radio-group>
        <el-date-picker
          v-if="newAnnouncement.publishMode === 'scheduled'"
          v-model="newAnnouncement.scheduledAt"
          type="datetime"
          placeholder="选择计划发布时间"
          format="YYYY-MM-DD HH:mm"
          value-format="YYYY-MM-DDTHH:mm:ss"
          style="width:100%;margin-top:8px"
        />
      </el-form-item>
      <el-form-item label="持续时间">
        <el-radio-group v-model="newAnnouncement.durationMode">
          <el-radio value="forever">永久有效</el-radio>
          <el-radio value="custom">设置结束时间</el-radio>
        </el-radio-group>
        <el-date-picker
          v-if="newAnnouncement.durationMode === 'custom'"
          v-model="newAnnouncement.expiresAt"
          type="datetime"
          placeholder="选择公告结束时间"
          format="YYYY-MM-DD HH:mm"
          value-format="YYYY-MM-DDTHH:mm:ss"
          style="width:100%;margin-top:8px"
        />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="publishDialogVisible = false">返回工作台</el-button>
      <el-button v-if="!pendingPublication && !publicationBlocked" type="primary" :loading="publishSaving" @click="publishAnnouncement">
        {{ newAnnouncement.targetChannel === 'oms' ? '推送至 OMS' : '发布至 ERP' }}
      </el-button>
    </template>
  </el-dialog>

  <el-dialog v-model="editDialogVisible" title="编辑系统公告" width="520px" :close-on-click-modal="!editSaving && !editReloading" :close-on-press-escape="!editSaving && !editReloading" :show-close="!editSaving && !editReloading">
    <el-alert v-if="editFeedback" :title="editFeedback" type="warning" :closable="false" />
    <el-form v-if="editingAnnouncement" label-width="88px" :disabled="editSaving || editReloading">
      <el-form-item label="公告标题">
        <el-input v-model="editingAnnouncement.title" maxlength="30" />
      </el-form-item>
      <el-form-item label="公告分类">
        <el-select v-model="editingAnnouncement.category" style="width:100%">
          <el-option label="系统" value="系统" />
          <el-option label="运营" value="运营" />
          <el-option label="仓库" value="仓库" />
          <el-option label="财务" value="财务" />
        </el-select>
      </el-form-item>
      <el-form-item label="公告正文">
        <el-input v-model="editingAnnouncement.text" type="textarea" :rows="4" maxlength="300" show-word-limit />
      </el-form-item>
      <el-form-item label="发布时间">
        <el-radio-group v-model="editingAnnouncement.publishMode">
          <el-radio value="immediate">立即发布</el-radio>
          <el-radio value="scheduled">定时发布</el-radio>
        </el-radio-group>
        <el-date-picker
          v-if="editingAnnouncement.publishMode === 'scheduled'"
          v-model="editingAnnouncement.scheduledAt"
          type="datetime"
          placeholder="选择计划发布时间"
          format="YYYY-MM-DD HH:mm"
          value-format="YYYY-MM-DDTHH:mm:ss"
          style="width:100%;margin-top:8px"
        />
      </el-form-item>
      <el-form-item label="持续时间">
        <el-radio-group v-model="editingAnnouncement.durationMode">
          <el-radio value="forever">永久有效</el-radio>
          <el-radio value="custom">设置结束时间</el-radio>
        </el-radio-group>
        <el-date-picker
          v-if="editingAnnouncement.durationMode === 'custom'"
          v-model="editingAnnouncement.expiresAt"
          type="datetime"
          placeholder="选择公告结束时间"
          format="YYYY-MM-DD HH:mm"
          value-format="YYYY-MM-DDTHH:mm:ss"
          style="width:100%;margin-top:8px"
        />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button :disabled="editSaving || editReloading" @click="editDialogVisible = false">取消</el-button>
      <el-button :disabled="editSaving" :loading="editReloading" @click="reloadEditingAnnouncement">重新加载最新公告</el-button>
      <el-button type="primary" :disabled="editReloading" :loading="editSaving" @click="saveAnnouncement">保存修改</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.dashboard {
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.greeting-card {
  min-height: 170px;
  padding: 28px 30px;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  position: relative;
  overflow: hidden;
  border: 1px solid var(--bw-border-strong);
  border-radius: 20px;
  background: var(--bw-hero);
  box-shadow: var(--bw-shadow);
  isolation: isolate;
}
.greeting-card::before {
  content: '';
  position: absolute;
  z-index: -1;
  inset: 0;
  background:
    linear-gradient(var(--bw-hero-grid) 1px, transparent 1px),
    linear-gradient(90deg, var(--bw-hero-grid) 1px, transparent 1px);
  background-size: 36px 36px;
  mask-image: linear-gradient(90deg, transparent 0%, black 48%);
  opacity: 0.9;
}
.greeting-card::after {
  content: '';
  position: absolute;
  width: 240px;
  height: 240px;
  right: 3%;
  top: -150px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 50%;
  box-shadow:
    0 0 0 28px rgba(255, 255, 255, 0.03),
    0 0 0 56px rgba(255, 255, 255, 0.02);
}
.hero-eyebrow {
  display: block;
  margin-bottom: 12px;
  color: var(--bw-hero-muted);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.22em;
}
.greeting-card h3 {
  color: var(--bw-hero-ink);
  font-size: clamp(24px, 3vw, 34px);
  font-weight: 750;
  letter-spacing: -0.04em;
}
.greeting-card p {
  margin-top: 7px;
  color: var(--bw-hero-muted);
  font-size: 13px;
}
.hero-status {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  position: relative;
  z-index: 1;
  color: var(--bw-status-text);
  background: var(--bw-status-bg);
  border: 1px solid var(--bw-status-border);
  border-radius: 999px;
  font-size: 11px;
}
.hero-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.2);
}
.kpi-strip {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 14px;
  overflow: visible;
  background: transparent;
  border: 0;
  border-radius: 0;
}
.section-title {
  display: flex;
  align-items: center;
  gap: 9px;
  margin: 3px 0 -10px;
  color: var(--bw-ink);
  font-size: 15px;
  font-weight: 650;
}
.section-title::before {
  content: '';
  width: 3px;
  height: 16px;
  border-radius: 999px;
  background: var(--bw-ink);
}
.quick-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.quick-entry {
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  transition: all 0.2s ease;
  min-height: 64px;
  padding: 14px 16px;
  color: var(--bw-ink);
  background: var(--bw-card);
  border: 1px solid var(--bw-border);
  border-radius: 14px;
  box-shadow: var(--bw-shadow);
}
.quick-entry :deep(.nav-ico) {
  width: 34px;
  height: 34px;
  padding: 8px;
  color: var(--bw-ink);
  background: var(--bw-paper);
  border: 1px solid var(--bw-border);
  border-radius: 10px;
}
.quick-entry:hover {
  border-color: var(--bw-border-strong);
  box-shadow: var(--bw-shadow-hover);
  transform: translateY(-2px);
}
.pipeline-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.pipeline-grid,
.pipeline-block {
  min-width: 0;
}
.pipeline-block-head {
  margin-bottom: 9px;
}
.pipeline-block-title {
  color: var(--bw-ink);
  font-size: 13px;
  font-weight: 600;
}
.pipeline-block-desc {
  color: var(--bw-muted);
}
.pipeline-card {
  min-height: 106px;
  padding: 20px;
  display: flex;
  align-items: center;
  background: var(--bw-card);
  border: 1px solid var(--bw-border);
  border-radius: 16px;
  box-shadow: var(--bw-shadow);
  min-width: 0;
  max-width: 100%;
}
.pipeline-steps {
  display: flex;
  align-items: center;
  width: 100%;
  justify-content: space-around;
  flex-wrap: nowrap;
}
.pipe-step {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  position: relative;
  flex: 1;
  padding: 0 14px;
}
.pipe-step:not(:last-child)::after {
  content: '→';
  position: absolute;
  right: -6px;
  top: 8px;
  color: var(--bw-faint);
  font-size: 12px;
}
.pipe-dot {
  font-family: var(--font-mono);
  font-size: 10px;
  border: 1px solid var(--bw-border-strong);
  border-radius: 999px;
  white-space: nowrap;
  color: var(--bw-ink);
  background: var(--bw-paper);
  padding: 2px 8px;
}
.pipe-dot.warn {
  color: var(--bw-ink);
  background: var(--bw-card);
  border-color: var(--bw-ink);
  font-weight: 700;
}
.pipe-label {
  color: var(--bw-muted);
}
.grid-2 {
  display: grid;
  grid-template-columns: 1.45fr 1fr;
  gap: 16px;
}
.card {
  overflow: hidden;
  background: var(--bw-card);
  border: 1px solid var(--bw-border);
  border-radius: 16px;
  box-shadow: var(--bw-shadow);
}
.card-header {
  padding: 16px 18px;
  color: var(--bw-ink);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
  border-bottom: 1px solid var(--bw-border);
}
.card-body {
  padding: 8px 18px 12px;
}
.todo-item,
.announce-item {
  padding: 13px 2px;
  cursor: pointer;
  border-bottom: 1px solid var(--bw-border);
  transition: background 0.15s ease;
}
.todo-item.muted {
  cursor: default;
}
.todo-item.muted:hover {
  background: transparent;
}
.todo-title {
  font-size: 13px;
  font-weight: 500;
}
.todo-desc {
  font-size: 11px;
  margin-top: 2px;
}
.announce-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.announce-actions {
  display: flex;
  gap: 4px;
  margin-left: 8px;
}
.announce-item--scheduled {
  background: #fffaf0;
}
.announce-meta {
  font-size: 11px;
  color: #909399;
  margin-top: 4px;
}
.announce-text {
  font-size: 12px;
  margin-top: 4px;
}
.field-hint {
  font-size: 12px;
  color: var(--bw-muted);
  margin-top: 6px;
  line-height: 1.5;
}
.todo-item:hover {
  background: var(--bw-paper);
}
.todo-title,
.announce-title {
  color: var(--bw-ink);
}
.todo-desc,
.announce-time {
  color: var(--bw-muted);
}
.announce-text {
  color: var(--bw-mid);
}

@media (max-width: 1280px) {
  .kpi-strip {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
@media (max-width: 840px) {
  .greeting-card {
    min-height: 150px;
    padding: 24px;
  }
  .hero-status {
    display: none;
  }
  .kpi-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .quick-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .grid-2,
  .pipeline-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 520px) {
  .kpi-strip {
    grid-template-columns: 1fr;
  }
  .pipeline-card {
    overflow: hidden;
  }
  .pipeline-steps {
    width: 100%;
    max-width: 100%;
    justify-content: flex-start;
    overflow-x: auto;
    overscroll-behavior-inline: contain;
    padding-bottom: 5px;
  }
  .pipe-step {
    min-width: 118px;
  }
  .announce-head {
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .announce-time {
    margin-left: 0;
  }
}
</style>
