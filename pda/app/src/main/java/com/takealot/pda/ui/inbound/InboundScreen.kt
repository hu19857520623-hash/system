package com.takealot.pda.ui.inbound

import com.takealot.pda.data.qcSubmissionStatus

import com.takealot.pda.data.mergeWorkListPages

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.takealot.pda.PdaApp
import com.takealot.pda.data.ErpException
import com.takealot.pda.data.InboundItem
import com.takealot.pda.data.InboundOrder
import com.takealot.pda.data.inboundDisplaySku
import com.takealot.pda.data.inboundDisplayMessage
import com.takealot.pda.data.itemForScan
import com.takealot.pda.data.resolveSkuScan
import com.takealot.pda.data.skuInResolvedQcScan
import com.takealot.pda.data.withQcSnapshot
import com.takealot.pda.data.withCartonSnapshot
import com.takealot.pda.data.withPutawaySnapshot
import com.takealot.pda.data.PutawayIdentity
import com.takealot.pda.data.PdaResumeWork
import com.takealot.pda.data.catalogBindingWarehouse
import com.takealot.pda.scan.ScanCodeClassifier
import com.takealot.pda.scan.ScanBus
import com.takealot.pda.scan.QueuedScan
import com.takealot.pda.scan.ScanDiagnostics
import com.takealot.pda.ui.components.BigButton
import com.takealot.pda.ui.components.DocumentCard
import com.takealot.pda.ui.components.Feedback
import com.takealot.pda.ui.components.FeedbackBar
import com.takealot.pda.ui.components.KeyValue
import com.takealot.pda.ui.components.Panel
import com.takealot.pda.ui.components.QtyButton
import com.takealot.pda.ui.components.QuantityReductionDialog
import com.takealot.pda.ui.components.ScanField
import com.takealot.pda.ui.components.ScanQueueStatus
import com.takealot.pda.ui.components.ScanReceiptStatus
import com.takealot.pda.ui.components.SkuCard
import com.takealot.pda.ui.components.StatusChip
import com.takealot.pda.ui.components.fieldColors
import com.takealot.pda.ui.theme.PdaAccent
import com.takealot.pda.ui.theme.PdaInbound
import com.takealot.pda.ui.theme.PdaMuted
import com.takealot.pda.ui.theme.PdaOk
import com.takealot.pda.ui.theme.PdaSurface2
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaText
import com.takealot.pda.ui.theme.PdaWarn
import com.takealot.pda.ui.i18n.tr
import kotlinx.coroutines.launch
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay

enum class InboundMode(val key: String, val title: String, val scanLabel: String) {
    Arrival("arrival", "电商入库", "扫入库单号"),
    Receive("receive", "确认箱数", "扫外箱箱唛"),
    Qc("qc", "清点数量", "扫 SKU / 已绑 990"),
    Catalog("catalog", "货盘入库", "扫入库单号绑定，再扫 SKU"),
    Putaway("putaway", "上架", "扫 SKU / 已绑 990 或库位");
    companion object { fun from(key: String) = entries.find { it.key == key } ?: Arrival }
}

class InboundViewModel : ViewModel() {
    private val api get() = PdaApp.instance.api
    private val session get() = PdaApp.instance.session
    var mode by mutableStateOf(InboundMode.Arrival)
    var scan by mutableStateOf("")
    var cartonCount by mutableIntStateOf(1)
    var qcIncrement by mutableIntStateOf(1)
    var catalogQuantity by mutableStateOf("")
    var order by mutableStateOf<InboundOrder?>(null)
    var feedback by mutableStateOf<Feedback?>(null)
    var busy by mutableStateOf(false)
    var pendingScanCount by mutableIntStateOf(0)
    var lastReadCode by mutableStateOf("")
    var stageNotice by mutableStateOf<String?>(null)
    var selectedItemId by mutableStateOf<Int?>(null)
    var locationCode by mutableStateOf("")
    var putawayQty by mutableIntStateOf(1)
    var lengthCm by mutableStateOf("")
    var widthCm by mutableStateOf("")
    var heightCm by mutableStateOf("")
    var weightKg by mutableStateOf("")
    var acceptDiff by mutableStateOf(false)
    var exceptionReason by mutableStateOf("")
    var showExceptionRelease by mutableStateOf(false)
    var showCartonDifference by mutableStateOf(false)
    var showQcDifference by mutableStateOf(false)
    var qcDifferenceReason by mutableStateOf("")
    var cartonDifferenceReason by mutableStateOf("")
    var unknownScanCode by mutableStateOf<String?>(null)
    var unknownScanRemark by mutableStateOf("")
    var qcIssueItemId by mutableStateOf<Int?>(null)
    var qcIssueType by mutableStateOf("short")
    var qcIssueQty by mutableStateOf("")
    var qcIssueRemark by mutableStateOf("")
    var pendingOrders by mutableStateOf<List<InboundOrder>>(emptyList())
    var putawayDoneNo by mutableStateOf<String?>(null)
    var reductionMode by mutableStateOf<String?>(null)
    var reductionItemId by mutableStateOf<Int?>(null)
    var reductionCurrent by mutableIntStateOf(0)
    val selectedItem: InboundItem? get() = order?.itemList?.find { it.id == selectedItemId }
    val scannedCartonCount: Int
        get() = order?.cartonList?.count { it.status == "received" } ?: 0
    private var workGeneration = 0
    private data class InboundQueuedScan(
        val scan: QueuedScan,
        val quantity: Int,
        val mode: InboundMode,
        val generation: Int,
    )
    private val scanQueue = Channel<InboundQueuedScan>(64)

    init {
        viewModelScope.launch {
            for (queued in scanQueue) {
                while (busy) delay(40)
                pendingScanCount = (pendingScanCount - 1).coerceAtLeast(0)
                if (queued.mode != mode || queued.generation != workGeneration) {
                    feedback = Feedback(false, "作业已切换，上一作业排队的扫码未提交，请核对后重新扫描")
                    continue
                }
                val started = System.nanoTime()
                val scanMode = mode.key
                try { runScan(queued.scan.code, queued.quantity) } finally { ScanDiagnostics.recordScan(queued.scan, started, "inbound", scanMode) }
            }
        }
    }

    val countingCartonBlock get() = order
        ?.takeIf { it.statusKey in setOf("arrived", "receiving") && mode == InboundMode.Qc }
        ?.cartonBlockMessage
    val canConfirmCarton get() = session.hasPerm("inbound.receive")

    fun displaySku(value: String): String = inboundDisplaySku(value, order?.omsCustomerCode)

    fun displayMessage(value: String): String = inboundDisplayMessage(value, order?.omsCustomerCode)

    private fun applyOrder(detail: InboundOrder?) {
        if (order != null && order?.id != detail?.id) workGeneration++
        order = detail
        if (detail != null) {
            cartonCount = maxOf(
                1,
                detail.receivedCartonCount ?: 0,
                detail.cartonList.count { it.status == "received" },
            )
        }
    }

    fun bindMode(key: String) {
        workGeneration++
        applyOrder(null)
        selectedItemId = null
        locationCode = ""
        lastReadCode = ""
        catalogQuantity = ""
        mode = InboundMode.from(key); feedback = null; scan = ""; stageNotice = null
        if (mode == InboundMode.Putaway) loadPendingPutaway()
        val resume = PdaApp.instance.workJournal.active("inbound", mode.key) ?: return
        val generation = workGeneration
        busy = true
        viewModelScope.launch {
            try {
                val detail = api.inboundDetail(resume.orderId)
                if (generation != workGeneration) return@launch
                PdaApp.instance.workJournal.verifyResumeDetail(resume, detail.id, detail.no, detail.warehouseCode)
                if (retireClosedOrder(detail)) return@launch
                applyOrder(detail)
                if (!enterPutawayIfReady()) feedback = Feedback(true, "已恢复 ${resume.orderNo} 的未完成作业")
            } catch (e: Exception) {
                if (generation == workGeneration) feedback = Feedback(false, e.message ?: "恢复作业失败，请重新扫描入库单号")
                // Failed reads must not erase the saved task; the operator can retry from home.
            } finally { if (generation == workGeneration) busy = false }
        }
    }

    var pendingPutawayLoading by mutableStateOf(false)
        private set
    var pendingPutawayError by mutableStateOf<String?>(null)
        private set
    private var pendingPutawayRequest = 0
    private var pendingPutawayNextPage = 1
    var pendingPutawayHasMore by mutableStateOf(false)
        private set

    fun retryPendingPutaway() = loadPendingPutaway(append = pendingPutawayNextPage > 1)

    fun loadPendingPutaway(append: Boolean = false) {
        if (append && (pendingPutawayLoading || !pendingPutawayHasMore)) return
        val request = ++pendingPutawayRequest
        val warehouse = session.warehouseCode
        val userId = session.userId
        val token = session.token
        val requestedPage = if (append) pendingPutawayNextPage else 1
        pendingPutawayLoading = true
        pendingPutawayError = null
        if (!append) { pendingOrders = emptyList(); pendingPutawayNextPage = 1; pendingPutawayHasMore = false }
        fun current() = request == pendingPutawayRequest && mode == InboundMode.Putaway && warehouse == session.warehouseCode &&
            userId == session.userId && token == session.token
        viewModelScope.launch {
            try {
                if (warehouse.isBlank()) throw ErpException("请先在首页选择作业仓库", code = 400)
                val page = api.inboundList(status = "pending_putaway", pageSize = 100, warehouseCode = warehouse, page = requestedPage)
                if (current()) {
                    val result = mergeWorkListPages(pendingOrders, listOf(page), requestedPage, { it.id }) { it.warehouseCode == warehouse }
                    pendingOrders = result.items
                    pendingPutawayNextPage = result.nextPage
                    pendingPutawayHasMore = result.hasMore
                }
            } catch (e: Exception) {
                if (current()) {
                    pendingPutawayError = if (e is ErpException && e.code in 400..499) e.message
                    else "无法读取待上架单据，请检查网络后重试"
                }
            } finally {
                if (request == pendingPutawayRequest) pendingPutawayLoading = false
            }
        }
    }

    fun openPendingOrder(id: Int) {
        if (busy || pendingScanCount > 0) {
            feedback = Feedback(false, "请等待扫码处理完成后再换单")
            return
        }
        busy = true
        feedback = null
        viewModelScope.launch {
            try {
                val detail = api.inboundDetail(id)
                if (detail.id != id) throw ErpException("入库单详情与所选单据不一致，请返回列表刷新后重试")
                bindPutawayOrder(detail)
            }
            catch (e: Exception) { feedback = Feedback(false, e.message ?: "打开单据失败") }
            finally { busy = false }
        }
    }
    fun onHardwareScan(code: String) { enqueueScan(code) }
    fun submitScan() {
        enqueueScan(scan)
    }

    private fun blockUnconfirmedPutaway(): Boolean {
        val orderId = order?.id ?: return false
        if (mode != InboundMode.Putaway || !PdaApp.instance.workJournal.pendingRecords().any {
                it.module == "inbound" && it.orderId == orderId &&
                    (it.retryEndpoint?.endsWith("/putaway") == true || it.mode == "resolve_exception")
            }) return false
        feedback = Feedback(false, "有上架或异常放行结果待确认，请返回首页打开「待同步记录」，确认原请求后继续上架")
        return true
    }

    private fun enqueueScan(raw: String) {
        if (blockUnconfirmedPutaway()) return
        if (hasPendingReduction()) { feedback = Feedback(false, "有减少数量请求待确认，请先到待同步页面处理后继续作业"); return }
        val code = raw.trim()
        if (code.isEmpty()) return
        if (mode == InboundMode.Catalog && order == null && (busy || pendingScanCount > 0)) {
            feedback = Feedback(false, "正在核对货盘入库单，请等单据绑定后输入件数，再重新扫描 SKU")
            return
        }
        if (mode == InboundMode.Catalog && order?.statusKey == "exception") {
            feedback = Feedback(false, "本单等待主管异常放行，放行后请刷新单据继续上架")
            return
        }
        countingCartonBlock?.let { feedback = Feedback(false, it); return }
        val quantity = if (mode != InboundMode.Catalog) qcIncrement else if (order == null) 0 else {
            catalogQuantity.toIntOrNull()?.takeIf { it in 1..999999 }
                ?: run { feedback = Feedback(false, "请先输入 1～999999 的整数件数，再扫描 SKU"); return }
        }
        if (showQcDifference || showCartonDifference || showExceptionRelease || reductionMode != null) {
            feedback = Feedback(false, "请先处理差异弹窗，或返回核对后继续扫码")
            return
        }
        scan = ""
        pendingScanCount += 1
        if (!scanQueue.trySend(InboundQueuedScan(QueuedScan(code), quantity, mode, workGeneration)).isSuccess) {
            pendingScanCount = (pendingScanCount - 1).coerceAtLeast(0)
            feedback = Feedback(false, "扫码队列已满，请稍后重试")
        } else lastReadCode = code
    }

    private suspend fun runScan(code: String, quantity: Int) {
        if (blockUnconfirmedPutaway() || blockUnconfirmedCartons()) return
        val currentId = order?.id
        if (currentId != null && PdaApp.instance.workJournal.pendingRecords().any {
                it.module == "inbound" && it.orderId == currentId &&
                    (it.mode == "measure" || it.mode == "qc_submit" || it.retryAction in setOf("scan_qc", "scan_catalog_qc"))
            }) {
            feedback = Feedback(false, "本单有清点或测量结果待确认，请返回首页处理「待同步记录」后重新扫描")
            return
        }
        val journal = PdaApp.instance.workJournal
        if (mode == InboundMode.Catalog && order == null && journal.pendingRecords().any {
                it.retryEndpoint == "/inbound/catalog-bind" && journal.canReplay(it) &&
                    it.scanCode.equals(code, ignoreCase = true) && it.catalogBindingWarehouse == session.warehouseCode
            }) {
            feedback = Feedback(false, "本单货盘绑定结果待确认，请返回首页到「待同步记录」重试原请求")
            return
        }
        busy = true; feedback = Feedback(false, "正在处理 ${displaySku(code)}…", processing = true)
        val recordId = journal.beginScan("inbound", mode.key, code, order?.id, order?.no)
        try {
            when (mode) {
                InboundMode.Arrival -> doArrival(code, recordId)
                InboundMode.Receive -> doReceiveScan(code, recordId)
                InboundMode.Qc -> doQcScan(code, recordId, quantity)
                InboundMode.Catalog -> doCatalogScan(code, recordId, quantity)
                InboundMode.Putaway -> handlePutawayScan(code, recordId)
            }
            journal.acknowledge(recordId, feedback?.message)
        } catch (e: Exception) {
            feedback = Feedback(false, displayMessage(e.message ?: "操作失败"))
            if (order != null && mode != InboundMode.Arrival && (
                    e.message.orEmpty().contains("不属于入库单") ||
                    e.message.orEmpty().contains("未匹配")
                )) {
                unknownScanCode = code
                unknownScanRemark = ""
            }
            if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message)
            else journal.fail(recordId, feedback?.message)
        } finally { busy = false }
    }

    private suspend fun doArrival(code: String, recordId: String) {
        val wh = session.warehouseCode
        if (wh.isBlank()) throw ErpException("请先在首页选择作业仓库")
        PdaApp.instance.workJournal.prepareRetry(recordId, "arrival", extra = wh)
        val res = api.submitPrepared(recordId) { api.arrivalScan(code, wh, recordId) }
        val message = res.message.orEmpty().ifBlank { if (res.alreadyScanned) "已到仓" else "到仓成功" }
        applyOrder(res.order)
        scan = ""
        enterReceiveAfterArrival(message)
        PdaApp.instance.workJournal.acknowledge(recordId, message)
        if (!refreshAfterConfirmedWrite()) return
        enterPutawayIfReady()
    }

    private fun enterReceiveAfterArrival(arrivalMessage: String) {
        val current = order ?: return
        val canReceive = session.hasPerm("inbound.receive")
        val canQc = session.hasPerm("inbound.qc")
        if (!canReceive && !canQc) {
            current.let { PdaApp.instance.workJournal.activate(PdaResumeWork("inbound", mode.key, it.id, it.no)) }
            feedback = Feedback(true, arrivalMessage)
            return
        }
        mode = InboundMode.Receive
        PdaApp.instance.workJournal.activate(PdaResumeWork("inbound", InboundMode.Receive.key, current.id, current.no))
        val next = when {
            canReceive && canQc -> "请先扫箱唛确认箱数，再进入清点数量扫 SKU"
            canReceive -> "请扫箱唛确认箱数"
            else -> "请由收货人员确认箱数后进入清点数量"
        }
        feedback = Feedback(true, "$arrivalMessage，已进入确认箱数。$next")
    }

    private suspend fun doReceiveScan(code: String, recordId: String) {
        val current = order
        if (current == null) {
            ensureOrder(code)
            scan = ""
            return
        }
        if (!canConfirmCarton) {
            throw ErpException("当前账号只能清点。请由收货人员确认箱数，再刷新本单继续")
        }
        if (matchesCurrentSku(code)) {
            throw ErpException("这是 SKU，当前只确认箱数，不计件。请扫外箱箱唛，确认箱数后再进入清点数量")
        }
        val expectedBox = current.cartonList.firstOrNull { it.boxCode.equals(code.trim(), ignoreCase = true) }?.boxCode
        PdaApp.instance.workJournal.prepareRetry(recordId, "receive_box", extra = expectedBox)
        val res = api.submitPrepared(recordId) { api.receiveBox(current.id, code, recordId, current.no, expectedBox) }
        feedback = Feedback(true, displayMessage(res.message.orEmpty().ifBlank { "箱唛已确认，请继续扫箱唛；全部确认后点击确认箱数" }))
        val updated = order?.withCartonSnapshot(res)
        if (updated != null) applyOrder(updated)
        if (updated?.receivingVersion == null) refreshAfterConfirmedWrite()
        scan = ""
    }

    private suspend fun doCatalogScan(code: String, recordId: String, quantity: Int) {
        if (order == null) {
            val warehouseCode = session.warehouseCode
            PdaApp.instance.workJournal.preparePostRetry(recordId, "/inbound/catalog-bind", mapOf("scanCode" to code, "warehouseCode" to warehouseCode))
            val detail = api.submitPrepared(recordId) { api.bindCatalogInbound(code, warehouseCode, recordId) }
            applyOrder(detail)
            PdaApp.instance.workJournal.activate(PdaResumeWork("inbound", mode.key, detail.id, detail.no))
            if (!enterPutawayIfReady()) {
                val next = countingCartonBlock ?: "输入本次件数后扫描 SKU，数量自动累加"
                feedback = Feedback(true, "已绑定货盘入库单 ${detail.no}。$next")
            }
            return
        }
        if (quantity !in 1..999999) throw ErpException("请先输入 1～999999 的整数件数，再扫描 SKU")
        if (order?.itemForScan(code) == null) throw ErpException("扫描码 $code 不属于当前货盘入库单，请扫描该单 SKU 或已绑定条码")
        applySkuScan(code, recordId, quantity)
    }

    private suspend fun doQcScan(code: String, recordId: String, quantity: Int) {
        val guess = ScanCodeClassifier.classify(code).typeKey
        if (order == null) {
            val bound = ensureOrder(code)
            scan = ""
            val next = countingCartonBlock ?: "请扫 SKU 或条码清点"
            feedback = Feedback(true, "已绑定 ${bound.no}。$next")
            return
        }
        if (guess == "inbound_no" && !matchesCurrentSku(code)) {
            scan = ""
            throw ErpException("这是入库单号，清点请扫该 SKU / 条码 / 已绑 990")
        }
        if (guess == "carton" && !matchesCurrentSku(code)) {
            scan = ""
            throw ErpException("清点请扫 SKU；箱唛请在「确认箱数」扫描")
        }
        applySkuScan(code, recordId, quantity)
    }

    private fun matchesCurrentSku(code: String): Boolean =
        order?.itemForScan(code) != null

    private suspend fun applySkuScan(code: String, recordId: String, increment: Int) {
        if (!session.hasPerm("inbound.qc")) {
            throw ErpException("扫 SKU 需要清点权限，请用仓库账号或在电脑端开通「入库 · 清点」")
        }
        val current = order ?: return
        val requestCode = current.resolveSkuScan(code)
        val catalogCount = mode == InboundMode.Catalog
        val action = if (catalogCount) "scan_catalog_qc" else "scan_qc"
        val expectedSku = current.skuInResolvedQcScan(requestCode)
        PdaApp.instance.workJournal.prepareRetry(recordId, action, quantity = increment, extra = requestCode, sku = expectedSku)
        val res = api.submitPrepared(recordId) {
            api.scanQc(current.id, requestCode, increment, recordId,
                catalogCount = catalogCount, orderNo = current.no, expectedSku = expectedSku)
        }
        if (res.itemId > 0) selectedItemId = res.itemId
        val sku = res.sku.orEmpty().ifBlank { code }
        feedback = Feedback(
            true,
            displayMessage(res.message.orEmpty().ifBlank { "${displaySku(sku)} +${res.increment}（实收 ${res.actualQty}/${res.expectedQty}）" }),
        )
        val updated = order?.withQcSnapshot(res)
        if (updated != null) applyOrder(updated)
        if (updated?.receivingVersion == null) refreshAfterConfirmedWrite()
        scan = ""
    }

    private fun enterQcAfterReceive(prefix: String) {
        if (!session.hasPerm("inbound.qc")) return
        val current = order ?: return
        mode = InboundMode.Qc
        stageNotice = "已切换到清点数量：现在扫 SKU，按件累计实收"
        PdaApp.instance.workJournal.activate(PdaResumeWork("inbound", InboundMode.Qc.key, current.id, current.no))
        val text = prefix.trim().ifBlank { "箱数已确认" }
        feedback = Feedback(true, "$text，已进入清点。请继续扫 SKU")
    }

    private suspend fun enterPutawayIfReady(): Boolean {
        val current = order ?: return false
        if (current.statusKey != "pending_putaway") return false
        if (!session.hasPerm("inbound.putaway")) {
            PdaApp.instance.workJournal.clearActive("inbound", current.id)
            stageNotice = "清点已完成，待上架：请交接给上架人员"
            feedback = Feedback(true, "${current.no} 清点完成，等待上架人员处理")
            return true
        }
        mode = InboundMode.Putaway
        bindPutawayOrder(current)
        stageNotice = "清点已提交，已进入上架：扫 SKU，再扫库位"
        return true
    }

    private suspend fun ensureOrder(code: String): InboundOrder {
        val warehouse = session.warehouseCode
        if (warehouse.isBlank()) throw ErpException("请先在首页选择作业仓库")
        val id = api.lookupInboundId(code, warehouse)
        val detail = api.inboundDetail(id)
        if (detail.id != id) throw ErpException("入库单详情与扫码匹配的单据不一致，请重新扫描")
        verifyInboundWarehouse(detail)
        val allowedStatuses = when (mode) {
            InboundMode.Receive -> setOf("arrived", "receiving")
            InboundMode.Qc -> setOf("arrived", "receiving", "pending_putaway", "exception")
            InboundMode.Putaway -> setOf("pending_putaway")
            else -> emptySet()
        }
        if (detail.statusKey !in allowedStatuses) {
            throw ErpException("当前状态「${detail.statusText}」不可进行${mode.title}，请选择可作业的入库单")
        }
        applyOrder(detail)
        PdaApp.instance.workJournal.activate(PdaResumeWork("inbound", mode.key, detail.id, detail.no))
        return detail
    }

    private fun verifyInboundWarehouse(detail: InboundOrder) {
        if (session.warehouseCode.isBlank()) throw ErpException("请先在首页选择作业仓库")
        if (detail.warehouseCode.isNullOrBlank()) throw ErpException("入库单详情缺少所属仓库，请刷新单据后重试")
        if (detail.warehouseCode != session.warehouseCode) {
            throw ErpException("该入库单属于 ${detail.warehouseCode}，当前作业仓为 ${session.warehouseCode}")
        }
    }

    private suspend fun bindPutawayOrder(detail: InboundOrder) {
        verifyInboundWarehouse(detail)
        if (detail.statusKey != "pending_putaway" && detail.statusKey != "exception") {
            throw ErpException("当前状态「${detail.statusText}」不可上架，仅待上架单据可进入")
        }
        applyOrder(detail)
        val first = detail.itemList.firstOrNull {
            (it.actualQty ?: 0) > 0 && it.remainingPutaway > 0
        }
        selectedItemId = first?.id
        putawayQty = first?.remainingPutaway?.coerceAtLeast(1) ?: 1
        locationCode = ""
        PdaApp.instance.workJournal.activate(PdaResumeWork("inbound", mode.key, detail.id, detail.no))
        feedback = Feedback(true, "已进入 ${detail.no}，请扫 SKU，再扫库位")
    }

    private suspend fun handlePutawayScan(code: String, recordId: String) {
        val guess = ScanCodeClassifier.classify(code).typeKey
        val skuHit = order?.itemForScan(code)
        if (order == null || (guess == "inbound_no" && skuHit == null)) {
            val bound = ensureOrder(code)
            bindPutawayOrder(bound)
            scan = ""
            return
        }
        if (skuHit != null) {
            selectedItemId = null
            locationCode = ""
            if ((skuHit.actualQty ?: 0) <= 0) {
                feedback = Feedback(false, "${displaySku(skuHit.skuCode)} 清点实收为 0，不可上架")
                scan = ""; return
            }
            if (skuHit.remainingPutaway <= 0) {
                feedback = Feedback(false, "${displaySku(skuHit.skuCode)} 已上架完成，请扫下一件 SKU")
                scan = ""; return
            }
            selectedItemId = skuHit.id
            putawayQty = skuHit.remainingPutaway.coerceAtLeast(1)
            lengthCm = skuHit.lengthCm?.takeIf { it > 0 }?.toString().orEmpty()
            widthCm = skuHit.widthCm?.takeIf { it > 0 }?.toString().orEmpty()
            heightCm = skuHit.heightCm?.takeIf { it > 0 }?.toString().orEmpty()
            weightKg = skuHit.weightKg?.takeIf { it > 0 }?.toString().orEmpty()
            feedback = Feedback(true, "已选 ${displaySku(skuHit.skuCode)}，待上架 ${skuHit.remainingPutaway}，可改每次件数后扫库位")
            scan = ""; return
        }
        if (guess !in setOf("location", "unknown")) {
            selectedItemId = null
            locationCode = ""
            throw ErpException("扫码内容与本单 SKU 或上架库位不匹配，请重新扫描本单待上架 SKU")
        }
        if (selectedItemId == null) { feedback = Feedback(false, "请先扫描待上架 SKU"); return }
        locationCode = code.trim().uppercase(); scan = ""; doPutaway(recordId)
    }

    fun submitPutaway() {
        if (blockUnconfirmedPutaway()) return
        if (busy || pendingScanCount > 0) {
            feedback = Feedback(false, "请等待扫码处理完成后再确认上架")
            return
        }
        if (hasPendingReduction()) { feedback = Feedback(false, "请先确认待同步的减少数量请求"); return }
        busy = true
        viewModelScope.launch {
            val o = order
            val recordId = PdaApp.instance.workJournal.beginScan("inbound", "putaway", locationCode, o?.id, o?.no)
            try {
                doPutaway(recordId)
                PdaApp.instance.workJournal.acknowledge(recordId, feedback?.message)
            }
            catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "上架失败")
                if (PdaApp.instance.workJournal.isRetriable(e)) PdaApp.instance.workJournal.retainForRetry(recordId, feedback?.message)
                else PdaApp.instance.workJournal.fail(recordId, feedback?.message)
            }
            finally { busy = false }
        }
    }

    private suspend fun doPutaway(recordId: String) {
        val loc = locationCode.trim().uppercase()
        locationCode = ""
        val o = order ?: throw ErpException("请先扫描或点选待上架入库单")
        val item = selectedItem ?: throw ErpException("请先扫描待上架 SKU")
        if (loc.isBlank()) throw ErpException("请扫描或输入本次上架库位")
        if (!item.hasMeasuredDims()) throw ErpException("${displaySku(item.skuCode)} 请先填写并保存体积")
        if (putawayQty !in 1..item.remainingPutaway) throw ErpException("本次件数超出待上架数量，请核对剩余件数后重试")
        val qty = putawayQty
        val version = o.measurementVersion ?: throw ErpException("请先刷新单据并核对最新测量与待上架件数")
        val payload = mapOf(
            "expectedVersion" to version,
            "items" to listOf(mapOf(
                "inboundItemId" to item.id,
                "lines" to listOf(mapOf("locationCode" to loc, "qty" to qty)),
            )),
        )
        PdaApp.instance.workJournal.preparePostRetry(
            recordId, "/inbound/${o.id}/putaway", payload, PutawayIdentity(o.warehouseCode, mapOf(item.id to item.skuCode)),
        )
        val result = api.submitPrepared(recordId) { api.putaway(o, payload, recordId) }
        val updated = order?.withPutawaySnapshot(result)
        if (updated != null) applyOrder(updated)
        if (!refreshAfterConfirmedWrite()) return
        val remaining = order?.itemList?.sumOf { it.remainingPutaway } ?: 0
        if (remaining <= 0) {
            putawayDoneNo = o.no
            feedback = Feedback(true, "${o.no} 上架完成")
        } else {
            feedback = Feedback(true, "${displaySku(item.skuCode)} → $loc ×$qty；请扫描下一件 SKU")
            val next = order?.itemList?.firstOrNull {
                (it.actualQty ?: 0) > 0 && it.remainingPutaway > 0
            }
            selectedItemId = next?.id
            putawayQty = next?.remainingPutaway?.coerceAtLeast(1) ?: 1
        }
    }

    fun confirmQcDifference(accept: Boolean) {
        if (qcDifferenceReason.trim().length < 2) { feedback = Feedback(false, "请填写收货差异原因"); return }
        if (accept && !session.hasPerm("inbound.confirm_diff")) { feedback = Feedback(false, "无差异确认权限，请登记异常交主管处理"); return }
        val current = order ?: return
        order = current.copy(items = current.itemList.map { item ->
            if ((item.actualQty ?: 0) == item.expectedQty) item
            else item.copy(qcRemark = listOfNotNull(item.qcRemark?.takeIf { it.isNotBlank() }, qcDifferenceReason.trim()).joinToString("；"))
        })
        acceptDiff = accept
        showQcDifference = false
        submitQc(differenceConfirmed = true)
    }

    fun submitQc(differenceConfirmed: Boolean = false) {
        if (busy || pendingScanCount > 0) { feedback = Feedback(false, "请等待所有扫码录入完成后再提交清点"); return }
        if (PdaApp.instance.workJournal.pendingRecords().any { it.module == "inbound" && it.orderId == order?.id && it.state == "pending" }) {
            feedback = Feedback(false, "当前单据有待同步操作，请先确认后再提交清点"); return
        }
        if (hasPendingReduction()) { feedback = Feedback(false, "请先确认待同步的减少数量请求"); return }
        val o = order ?: return
        if (o.statusKey !in setOf("arrived", "receiving")) {
            feedback = Feedback(false, "当前状态「${o.statusText}」无需重复提交清点")
            return
        }
        countingCartonBlock?.let { feedback = Feedback(false, it); return }
        val version = o.receivingVersion
        if (version.isNullOrBlank()) {
            feedback = Feedback(false, "请先刷新单据并核对最新清点数量后提交")
            return
        }
        val hasDiff = o.itemList.any { (it.actualQty ?: 0) != it.expectedQty }
        if (hasDiff && !differenceConfirmed) {
            qcDifferenceReason = ""
            showQcDifference = true
            feedback = Feedback(false, "实收与应收不一致，请核对收货差异")
            return
        }
        viewModelScope.launch {
            busy = true
            val journal = PdaApp.instance.workJournal
            val recordId = journal.beginScan("inbound", "qc_submit", o.no, o.id, o.no)
            try {
                val items = o.itemList.map { mapOf(
                    "id" to it.id,
                    "sku" to it.skuCode,
                    "actualQty" to (it.actualQty ?: 0),
                    "qcStatus" to (qcSubmissionStatus(it.qcStatus)),
                    "qcRemark" to it.qcRemark,
                ) }
                val payload = buildMap {
                    put("expectedVersion", version)
                    put("items", items)
                    put("acceptDiff", acceptDiff)
                    if (mode == InboundMode.Catalog) put("catalogCount", true)
                }
                journal.preparePostRetry(recordId, "/inbound/${o.id}/qc", payload)
                api.submitPrepared(recordId) { api.submitQc(o.id, payload, recordId) }
                journal.acknowledge(recordId, "清点提交成功")
                if (!refreshAfterConfirmedWrite()) return@launch
                if (enterPutawayIfReady()) return@launch
                feedback = if (order?.statusKey == "exception") {
                    stageNotice = "清点已提交，存在异常：等待主管核对放行"
                    Feedback(false, "${o.no} 差异已登记，订单进入异常，等待主管核对放行")
                } else {
                    Feedback(true, "${o.no} 清点已提交；下一步：进入上架扫描")
                }
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "提交清点失败")
                if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message) else journal.fail(recordId, feedback?.message)
            }
            finally { busy = false }
        }
    }

    fun saveMeasure() {
        if (blockUnconfirmedCartons()) return
        countingCartonBlock?.let { feedback = Feedback(false, it); return }
        val o = order ?: return
        val item = selectedItem ?: run { feedback = Feedback(false, "请先点选 SKU"); return }
        val l = lengthCm.toDoubleOrNull() ?: 0.0
        val w = widthCm.toDoubleOrNull() ?: 0.0
        val h = heightCm.toDoubleOrNull() ?: 0.0
        val weight = weightKg.toDoubleOrNull()?.takeIf { it > 0 }
        if (listOf(l, w, h).any { !it.isFinite() || it <= 0 }) {
            feedback = Feedback(false, "请填写有效长宽高（cm）")
            return
        }
        if (busy || pendingScanCount > 0) return
        val endpoint = when (mode) {
            InboundMode.Putaway -> "measure-dimensions"
            InboundMode.Qc, InboundMode.Catalog, InboundMode.Receive -> "scan-qc"
            else -> { feedback = Feedback(false, "当前步骤不可保存测量"); return }
        }
        val journal = PdaApp.instance.workJournal
        if (journal.pendingRecords().any { it.module == "inbound" && it.orderId == o.id }) {
            feedback = Feedback(false, "请先在「待同步记录」核对本单原操作")
            return
        }
        val dimensions = mapOf("lengthCm" to l, "widthCm" to w, "heightCm" to h) +
            (weight?.let { mapOf("weightKg" to it) } ?: emptyMap())
        val payload = if (endpoint == "measure-dimensions") {
            val version = o.measurementVersion ?: run {
                feedback = Feedback(false, "请先刷新单据并核对最新测量资料")
                return
            }
            mapOf("expectedVersion" to version, "items" to listOf(dimensions + ("inboundItemId" to item.id)))
        } else {
            dimensions + mapOf("scanCode" to item.skuCode, "increment" to 0)
        }
        busy = true
        viewModelScope.launch {
            val recordId = journal.beginScan("inbound", "measure", item.skuCode, o.id, o.no)
            try {
                journal.preparePostRetry(recordId, "/inbound/${o.id}/$endpoint", payload)
                api.submitPrepared(recordId) {
                    if (endpoint == "measure-dimensions") api.measureDimensions(o.id, payload, recordId)
                    else api.scanQc(o.id, item.skuCode, 0, recordId, l, w, h, weight, orderNo = o.no, expectedSku = item.skuCode)
                }
                journal.acknowledge(recordId, "尺寸已保存")
                if (refreshAfterConfirmedWrite()) feedback = Feedback(true, "${displaySku(item.skuCode)} 长宽高重量已保存")
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "保存尺寸失败")
                if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message) else journal.fail(recordId, feedback?.message)
            } finally { busy = false }
        }
    }

    private suspend fun refreshAfterConfirmedWrite(): Boolean {
        return try {
            refreshOrder()
            true
        } catch (_: Exception) {
            order = order?.copy(receivingVersion = null, measurementVersion = null)
            feedback = Feedback(false, "ERP 已保存，单据刷新失败。请刷新核对最新进度后继续")
            false
        }
    }

    fun reloadCurrentOrder() {
        if (busy || pendingScanCount > 0 || order == null) return
        busy = true
        viewModelScope.launch {
            try {
                refreshOrder()
                val current = order ?: return@launch
                if (retireClosedOrder(current)) return@launch
                if (!enterPutawayIfReady()) feedback = Feedback(true, "已刷新单据，请核对当前进度")
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "刷新单据失败，请重试")
            } finally { busy = false }
        }
    }

    fun resolveException(reason: String) {
        val o = order ?: return
        if (busy || pendingScanCount > 0 || o.statusKey != "exception" || !session.hasPerm("inbound.handle_exception")) return
        val journal = PdaApp.instance.workJournal
        if (journal.pendingRecords().any { it.module == "inbound" && it.orderId == o.id }) {
            showExceptionRelease = false
            feedback = Feedback(false, "本单有结果待确认，请到「待同步记录」核对原请求")
            return
        }
        val version = o.receivingVersion ?: run {
            showExceptionRelease = false
            feedback = Feedback(false, "请先刷新单据再放行")
            return
        }
        if (reason.trim().length !in 2..500) {
            feedback = Feedback(false, "请填写 2～500 字的异常放行原因")
            return
        }
        val body = mapOf("reason" to reason.trim(), "expectedVersion" to version)
        busy = true
        viewModelScope.launch {
            val recordId = journal.beginScan("inbound", "resolve_exception", o.no, o.id, o.no)
            try {
                journal.preparePostRetry(recordId, "/inbound/${o.id}/resolve-exception", body)
                api.submitPrepared(recordId) { api.resolveException(o, body, recordId) }
                journal.acknowledge(recordId, "异常已放行")
                showExceptionRelease = false
                exceptionReason = ""
                if (!refreshAfterConfirmedWrite()) return@launch
                val latest = order ?: return@launch
                if (!retireClosedOrder(latest) && !enterPutawayIfReady()) {
                    feedback = Feedback(true, "原放行已确认，单据当前为「${latest.statusText}」，请按最新状态处理")
                }
            } catch (e: Exception) {
                showExceptionRelease = false
                val message = e.message ?: "异常放行失败"
                if (journal.isRetriable(e)) {
                    journal.retainForRetry(recordId, message)
                    feedback = Feedback(false, "放行结果待确认，请到「待同步记录」核对原请求")
                } else {
                    journal.fail(recordId, message)
                    feedback = Feedback(false, message)
                }
            } finally { busy = false }
        }
    }

    fun continueAfterCartons() {
        if (busy || pendingScanCount > 0 || mode != InboundMode.Receive ||
            !session.hasPerm("inbound.qc") || blockUnconfirmedCartons() || hasPendingReduction()) return
        busy = true
        viewModelScope.launch {
            try {
                refreshOrder()
                val current = order ?: return@launch
                when {
                    enterPutawayIfReady() -> Unit
                    current.statusKey !in setOf("arrived", "receiving") ->
                        feedback = Feedback(false, "当前状态「${current.statusText}」不可继续清点")
                    current.cartonBlockMessage != null -> feedback = Feedback(false, current.cartonBlockMessage.orEmpty())
                    else -> enterQcAfterReceive("实收箱数已确认")
                }
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "读取箱数失败，请刷新后重试")
            } finally { busy = false }
        }
    }

    fun confirmCartonCount(reason: String = "") {
        if (busy || pendingScanCount > 0) return
        if (!session.hasPerm("inbound.receive")) {
            feedback = Feedback(false, "请由有入库收货权限的人员确认实收箱数，再继续清点")
            return
        }
        if (blockUnconfirmedCartons()) {
            showCartonDifference = false
            return
        }
        if (hasPendingReduction()) { feedback = Feedback(false, "请先确认待同步的减少数量请求"); return }
        val original = order ?: run { feedback = Feedback(false, "请先扫描单号绑定入库单"); return }
        if (cartonCount < scannedCartonCount) {
            feedback = Feedback(false, "已扫码确认 $scannedCartonCount 箱，实收箱数不能改小")
            cartonCount = scannedCartonCount
            return
        }
        val expected = order?.cartonList?.size ?: 0
        if (expected > 0 && cartonCount != expected && reason.trim().length < 2) {
            showCartonDifference = true
            return
        }
        val count = cartonCount
        val id = original.id
        busy = true
        feedback = null
        viewModelScope.launch {
            val journal = PdaApp.instance.workJournal
            val recordId = journal.beginScan("inbound", "carton_count_submit", count.toString(), id, original.no)
            try {
                journal.preparePostRetry(recordId, "/inbound/$id/received-carton-count", mapOf("receivedCartonCount" to count, "differenceReason" to reason.trim()))
                api.submitPrepared(recordId) { api.recordReceivedCartonCount(original, count, reason, recordId) }
                journal.acknowledge(recordId, "箱数登记成功")
                showCartonDifference = false
                cartonDifferenceReason = ""
                if (!refreshAfterConfirmedWrite()) return@launch
                val latest = order ?: return@launch
                when {
                    retireClosedOrder(latest) || enterPutawayIfReady() -> Unit
                    latest.statusKey !in setOf("arrived", "receiving") ->
                        feedback = Feedback(false, "实收箱数已登记，当前状态「${latest.statusText}」不可继续清点")
                    mode == InboundMode.Catalog ->
                        feedback = Feedback(true, "实收箱数已确认，请输入本次件数并扫描 SKU")
                    latest.cartonBlockMessage != null ->
                        feedback = Feedback(false, latest.cartonBlockMessage.orEmpty())
                    !session.hasPerm("inbound.qc") ->
                        feedback = Feedback(true, "实收箱数已确认，请交接给有清点权限的人员")
                    else -> enterQcAfterReceive("实收箱数已确认")
                }
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "登记箱数失败")
                if (journal.isRetriable(e)) {
                    showCartonDifference = false
                    journal.retainForRetry(recordId, feedback?.message)
                    blockUnconfirmedCartons()
                } else journal.fail(recordId, feedback?.message)
            } finally { busy = false }
        }
    }

    fun openQcIssue(item: InboundItem) {
        qcIssueItemId = item.id
        qcIssueQty = (item.actualQty ?: 0).toString()
        qcIssueType = when {
            (item.actualQty ?: 0) < item.expectedQty -> "short"
            (item.actualQty ?: 0) > item.expectedQty -> "over"
            else -> "damaged"
        }
        qcIssueRemark = item.qcRemark.orEmpty()
    }

    fun saveQcIssue() {
        val itemId = qcIssueItemId ?: return
        val actual = qcIssueQty.toIntOrNull()
        if (actual == null || actual < 0) { feedback = Feedback(false, "实收数量必须是非负整数"); return }
        if (qcIssueRemark.trim().length < 2) { feedback = Feedback(false, "请填写至少 2 个字的差异说明"); return }
        val labels = mapOf("short" to "少收", "over" to "超收", "damaged" to "破损", "rejected" to "拒收")
        val label = labels[qcIssueType] ?: "差异"
        order = order?.copy(items = order?.itemList?.map {
            if (it.id == itemId) it.copy(
                actualQty = actual,
                qcStatus = if (qcIssueType == "damaged" || qcIssueType == "rejected") "fail" else "pass",
                qcRemark = "[$label] ${qcIssueRemark.trim()}",
                diffQty = actual - it.expectedQty,
            ) else it
        })
        qcIssueItemId = null
        feedback = Feedback(true, "$label 已记录，提交清点后写入 ERP")
    }

    fun reportUnknownBarcode() {
        val o = order ?: return
        val code = unknownScanCode ?: return
        if (busy || pendingScanCount > 0) return
        val journal = PdaApp.instance.workJournal
        if (journal.pendingRecords().any { it.module == "inbound" && it.orderId == o.id && it.mode == "report_exception" }) {
            unknownScanCode = null
            feedback = Feedback(false, "本单异常登记结果待确认，请到「待同步记录」核对原请求，勿重复登记")
            return
        }
        val remark = unknownScanRemark.trim()
        busy = true
        viewModelScope.launch {
            val recordId = journal.beginScan("inbound", "report_exception", code, o.id, o.no)
            try {
                val body = mapOf("exceptionType" to "unknown_barcode", "scanCode" to code, "remark" to remark)
                journal.preparePostRetry(recordId, "/inbound/${o.id}/report-exception", body)
                val res = api.submitPrepared(recordId) { api.reportInboundException(o.id, "unknown_barcode", code, remark, recordId) }
                journal.acknowledge(recordId, res.message)
                unknownScanCode = null
                unknownScanRemark = ""
                feedback = Feedback(true, displayMessage(res.message.orEmpty().ifBlank { "未知条码已登记，请返回继续清点" }))
            } catch (e: Exception) {
                val message = e.message ?: "异常登记失败"
                if (journal.isRetriable(e)) {
                    journal.retainForRetry(recordId, message)
                    unknownScanCode = null
                    feedback = Feedback(false, "异常登记结果待确认，请到「待同步记录」核对原请求，勿重复登记")
                } else {
                    journal.fail(recordId, message)
                    feedback = Feedback(false, message)
                }
            } finally { busy = false }
        }
    }

    fun finishPutawayDone() {
        if (busy || pendingScanCount > 0) return
        val no = putawayDoneNo
        putawayDoneNo = null
        clearOrder()
        feedback = Feedback(true, "${no.orEmpty()} 上架完成，已返回待上架列表")
    }

    fun clearOrder() {
        if (busy || pendingScanCount > 0) {
            feedback = Feedback(false, "请等待扫码处理完成后再换单")
            return
        }
        workGeneration++
        lastReadCode = ""
        catalogQuantity = ""
        reductionMode = null; reductionItemId = null
        stageNotice = null
        showQcDifference = false; qcDifferenceReason = ""; acceptDiff = false
        val clearedOrderId = order?.id
        order = null; selectedItemId = null; locationCode = ""; feedback = null; scan = ""
        unknownScanCode = null; qcIssueItemId = null; showCartonDifference = false
        if (clearedOrderId != null) PdaApp.instance.workJournal.clearActive("inbound", clearedOrderId)
        if (mode == InboundMode.Putaway) loadPendingPutaway()
    }

    fun openReduction(kind: String, item: InboundItem? = null) {
        if (busy || pendingScanCount > 0) return
        val current = order ?: return
        if (PdaApp.instance.workJournal.pendingRecords().any { it.module == "inbound" && it.orderId == current.id && it.state == "pending" }) {
            feedback = Feedback(false, "本单有请求结果待确认，请先到待同步页面处理，勿重复减少")
            return
        }
        val allowed = if (kind == "putaway") setOf("pending_putaway") else setOf("arrived", "receiving")
        if (current.statusKey !in allowed) { feedback = Feedback(false, "已提交或进入后续环节，请交主管处理"); return }
        reductionCurrent = when (kind) {
            "carton" -> maxOf(current.receivedCartonCount ?: 0, scannedCartonCount)
            "putaway" -> item?.putawayQty ?: 0
            else -> item?.actualQty ?: 0
        }
        if (reductionCurrent <= 0) return
        reductionItemId = item?.id
        reductionMode = kind
    }

    fun confirmReduction(quantity: Int, reason: String) {
        val current = order ?: return
        val kind = reductionMode ?: return
        if (busy || pendingScanCount > 0 || quantity !in 1..reductionCurrent || reason.trim().length < 2) return
        val itemId = reductionItemId
        val version = current.receivingVersion ?: run {
            reductionMode = null
            feedback = Feedback(false, "请先刷新单据并核对当前数量")
            return
        }
        val sku = current.itemList.find { it.id == itemId }?.skuCode
        val body = mapOf("inboundItemId" to itemId, "quantity" to quantity, "expectedCurrent" to reductionCurrent,
            "reason" to reason.trim(), "expectedVersion" to version)
        viewModelScope.launch {
            busy = true
            val journal = PdaApp.instance.workJournal
            val recordId = journal.beginScan("inbound", "reduce_$kind", itemId?.toString() ?: "箱数", current.id, current.no)
            try {
                journal.preparePostRetry(recordId, "/inbound/${current.id}/reduce-$kind", body, sku = sku)
                api.submitPrepared(recordId) { api.reduceInbound(current, kind, body + ("clientRequestId" to recordId), sku) }
                journal.acknowledge(recordId, "原减少数量请求已确认")
                reductionMode = null
                if (!refreshAfterConfirmedWrite()) return@launch
                val latest = order ?: return@launch
                if (!retireClosedOrder(latest) && (mode == InboundMode.Putaway || !enterPutawayIfReady())) {
                    feedback = Feedback(true, "原减少数量请求已确认，请按最新单据继续")
                }
            } catch (e: Exception) {
                feedback = Feedback(false, displayMessage(e.message ?: "减少失败"))
                if (journal.isRetriable(e)) {
                    journal.retainForRetry(recordId, feedback?.message)
                    reductionMode = null
                    feedback = Feedback(false, "减少请求结果待确认，请到待同步页面确认，勿再次减少")
                } else {
                    journal.fail(recordId, feedback?.message)
                    reductionMode = null
                    runCatching { refreshOrder() }
                }
            } finally { busy = false }
        }
    }

    private fun blockUnconfirmedCartons(): Boolean {
        val orderId = order?.id ?: return false
        if (PdaApp.instance.workJournal.pendingRecords().none {
                it.module == "inbound" && it.orderId == orderId &&
                    (it.mode == "carton_count_submit" || it.retryAction == "receive_box")
            }) return false
        feedback = Feedback(false, "本单收箱结果待确认，请到「待同步记录」核对原请求后刷新单据")
        return true
    }

    private fun hasPendingReduction(): Boolean = PdaApp.instance.workJournal.pendingRecords().any {
        it.module == "inbound" && it.orderId == order?.id && it.state == "pending" && it.mode.startsWith("reduce_")
    }

    private fun retireClosedOrder(detail: InboundOrder): Boolean {
        if (detail.statusKey !in setOf("completed", "confirmed", "cancelled")) return false
        PdaApp.instance.workJournal.clearActive("inbound", detail.id)
        applyOrder(null)
        selectedItemId = null
        locationCode = ""
        stageNotice = null
        feedback = Feedback(true, "${detail.no} 当前为「${detail.statusText}」，请选择其他单据")
        if (mode == InboundMode.Putaway) loadPendingPutaway()
        return true
    }

    private suspend fun refreshOrder() {
        val current = order ?: return
        val latest = api.inboundDetail(current.id)
        if (latest.id != current.id || latest.no != current.no || latest.warehouseCode != current.warehouseCode) {
            throw ErpException("读取的单据与原单不一致，请刷新重试")
        }
        applyOrder(latest)
        order?.let {
            if (it.statusKey in setOf("completed", "confirmed", "cancelled")) PdaApp.instance.workJournal.clearActive("inbound", it.id)
            else PdaApp.instance.workJournal.activate(PdaResumeWork("inbound", mode.key, it.id, it.no))
        }
        val still = order?.itemList?.find { it.id == selectedItemId }
        if (still == null) {
            selectedItemId = order?.itemList?.firstOrNull {
                (it.actualQty ?: 0) > 0 && it.remainingPutaway > 0
            }?.id
        }
    }
}

@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
fun InboundScreen(modeKey: String, onBack: () -> Unit, vm: InboundViewModel = viewModel()) {
    LaunchedEffect(modeKey) { vm.bindMode(modeKey) }
    LaunchedEffect(Unit) { ScanBus.codes.collect { vm.onHardwareScan(it) } }
    val order = vm.order
    val screenTitle = when (vm.mode) {
        InboundMode.Arrival -> tr("arrival")
        InboundMode.Receive -> tr("receive")
        InboundMode.Qc -> "清点数量"
        InboundMode.Catalog -> tr("catalog_inbound")
        InboundMode.Putaway -> tr("putaway")
    }
    val scanLabel = when (vm.mode) {
        InboundMode.Arrival -> tr("scan_inbound")
        InboundMode.Receive -> if (order == null) "扫入库单号 / 仓单号 / 跟踪号" else tr("scan_carton")
        InboundMode.Qc -> if (order == null) "扫入库单号 / 仓单号 / 跟踪号" else tr("scan_sku")
        InboundMode.Catalog -> if (order == null) "扫入库单号绑定作业" else "扫 SKU 录入本次件数"
        InboundMode.Putaway -> if (order == null) "扫入库单号 / 仓单号 / 跟踪号" else tr("scan_sku_location")
    }
    val contentScroll = rememberScrollState()
    LaunchedEffect(vm.mode) { contentScroll.scrollTo(0) }
    val stageColor = when (vm.mode) {
        InboundMode.Receive -> PdaAccent
        InboundMode.Qc -> PdaInbound
        InboundMode.Putaway -> PdaOk
        else -> PdaInbound
    }
    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(screenTitle, color = stageColor, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
            Text(
                tr("back"),
                color = PdaAccent,
                modifier = Modifier
                    .focusProperties { canFocus = false }
                    .clickable(onClick = onBack)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
        if (vm.mode != InboundMode.Arrival) {
            Column(Modifier.fillMaxWidth().background(stageColor.copy(alpha = 0.14f), RoundedCornerShape(10.dp)).padding(12.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                val step = when (vm.mode) { InboundMode.Catalog -> if (order == null) "① 扫单绑定作业" else "② 扫 SKU 清点数量"; InboundMode.Receive -> "① 确认箱数"; InboundMode.Qc -> "② 清点数量"; else -> "③ 上架" }
                Text(step, color = stageColor, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Text(if (vm.mode == InboundMode.Catalog) "① 扫入库单  →  ② 扫 SKU 计件  →  ③ 原有上架" else "① 箱数  →  ② 件数  →  ③ 上架", color = PdaText, fontSize = 13.sp)
                Text(when (vm.mode) {
                    InboundMode.Receive -> "本环节计「箱」：扫描外箱箱唛，核对实收箱数"
                    InboundMode.Qc -> "本环节计「件」：扫描 SKU / 商品条码，累计实收数量"
                    InboundMode.Catalog -> "仅 ERP 货盘采购入库单。先输入数量，再扫 SKU；同一 SKU 多次扫描累加数量"
                    else -> "本环节放入库位：扫描 SKU，再扫描目标库位"
                }, color = stageColor, fontSize = 13.sp)
                vm.stageNotice?.let { Text(vm.displayMessage(it), color = PdaText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
            }
        }
        Column(Modifier.weight(1f).verticalScroll(contentScroll), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        ScanField(vm.scan, { vm.scan = it }, { vm.submitScan() }, scanLabel, enabled = !vm.showQcDifference && !vm.showCartonDifference && vm.reductionMode == null, focusNonce = "${vm.mode.key}-${vm.busy}")
        ScanReceiptStatus(vm.displaySku(vm.lastReadCode), vm.busy, vm.pendingScanCount)
        ScanQueueStatus(vm.pendingScanCount, vm.busy)
        val feedback = vm.feedback
        val feedbackRequester = remember { BringIntoViewRequester() }
        LaunchedEffect(feedback?.eventId) {
            if (feedback != null && !feedback.ok && !feedback.processing) feedbackRequester.bringIntoView()
        }
        Column(Modifier.bringIntoViewRequester(feedbackRequester)) {
            FeedbackBar(feedback?.let { it.copy(message = vm.displayMessage(it.message)) })
        }
        if (vm.mode == InboundMode.Receive) {
            Text(
                if (vm.canConfirmCarton) "只扫外箱箱唛，只记箱数。确认箱数后再进入清点数量，扫 SKU 计件。"
                else "当前账号只能清点。收货人员确认箱数后，请刷新单据并继续清点。",
                color = PdaAccent,
                fontSize = 12.sp,
            )
        }
        if (vm.mode == InboundMode.Qc) {
            val blocked = vm.countingCartonBlock
            if (blocked == null) {
                Text("扫 SKU、商品条码或已绑 990，每扫一次按下方件数累加", color = PdaMuted, fontSize = 12.sp)
            } else {
                Text(blocked, color = PdaWarn, fontSize = 13.sp)
                Text("请返回首页进入「确认箱数」，或请收货人员确认后刷新本单。", color = PdaWarn, fontSize = 13.sp)
            }
        }
        if (vm.mode == InboundMode.Catalog && order != null && vm.countingCartonBlock == null) {
            OutlinedTextField(
                value = vm.catalogQuantity,
                onValueChange = { vm.catalogQuantity = it.filter(Char::isDigit).take(6) },
                label = { Text("本次扫码录入数量（件）") },
                supportingText = { Text("每次扫描按此数量累加到对应 SKU，可在下一次扫描前修改") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                colors = fieldColors(),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (vm.mode == InboundMode.Putaway) {
            Text(
                if (order == null) "扫入库单号进入，或点选下方待上架单据" else "扫 SKU / 条码 / 990 选品，可手填每次上架件数，再扫库位",
                color = PdaMuted,
                fontSize = 12.sp,
            )
        }
        var qtyDialog by remember { mutableStateOf<String?>(null) }
        var qtyDraft by remember { mutableStateOf("") }
        val putawayMax = (vm.selectedItem?.remainingPutaway ?: 0).coerceAtLeast(1)
        val cartonMin = vm.scannedCartonCount.coerceAtLeast(1)
        when (vm.mode) {
            InboundMode.Receive -> if (vm.canConfirmCarton) QtyRow(
                label = "实收箱数（箱）",
                value = vm.cartonCount,
                onChange = { vm.cartonCount = it.coerceAtLeast(cartonMin) },
                onNumberClick = {
                    qtyDraft = vm.cartonCount.toString()
                    qtyDialog = "carton"
                },
            )
            InboundMode.Qc -> QtyRow(
                label = "每扫一次增加（件）",
                value = vm.qcIncrement,
                onChange = { vm.qcIncrement = it.coerceAtLeast(1) },
                onNumberClick = {
                    qtyDraft = vm.qcIncrement.toString()
                    qtyDialog = "qc"
                },
            )
            InboundMode.Putaway -> if (order != null) QtyRow(
                label = "每次上架件数",
                value = vm.putawayQty,
                onChange = { vm.putawayQty = it.coerceIn(1, putawayMax) },
                onNumberClick = {
                    qtyDraft = vm.putawayQty.toString()
                    qtyDialog = "putaway"
                },
            )
            else -> {}
        }
        if (qtyDialog != null) {
            val dialogTitle = when (qtyDialog) {
                "carton" -> "实收箱数"
                "putaway" -> "每次上架件数"
                else -> "每次件数"
            }
            val fieldLabel = if (qtyDialog == "carton") "箱数" else "件数"
            val maxQty = if (qtyDialog == "putaway") putawayMax else 9999
            val minQty = if (qtyDialog == "carton") cartonMin else 1
            AlertDialog(
                onDismissRequest = { qtyDialog = null },
                title = { Text(dialogTitle) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("点数字手填，或用 − / + 调整。", color = PdaMuted, fontSize = 13.sp)
                        if (qtyDialog == "carton" && vm.scannedCartonCount > 0) {
                            Text(
                                "已扫码确认 ${vm.scannedCartonCount} 箱，不能填写更小数量。",
                                color = PdaWarn,
                                fontSize = 12.sp,
                            )
                        }
                        OutlinedTextField(
                            value = qtyDraft,
                            onValueChange = { raw -> qtyDraft = raw.filter { ch -> ch.isDigit() }.take(4) },
                            label = { Text(fieldLabel) },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            colors = fieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                },
                confirmButton = {
                    TextButton(enabled = !vm.busy && qtyDraft.toIntOrNull()?.let { it in minQty..maxQty } == true, onClick = {
                        val n = qtyDraft.toIntOrNull()?.coerceIn(minQty, maxQty) ?: minQty
                        when (qtyDialog) {
                            "carton" -> vm.cartonCount = n
                            "putaway" -> vm.putawayQty = n
                            else -> vm.qcIncrement = n
                        }
                        qtyDialog = null
                    }) { Text("确定", color = PdaAccent) }
                },
                dismissButton = { TextButton(onClick = { qtyDialog = null }) { Text("取消") } },
            )
        }
        if (order == null) {
            if (vm.mode == InboundMode.Putaway) {
                Text("待上架入库单", color = PdaInbound, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                val listError = vm.pendingPutawayError
                if (vm.pendingPutawayLoading) {
                    Text("正在读取待上架单据…", color = PdaMuted, fontSize = 13.sp)
                } else if (listError != null) {
                    FeedbackBar(Feedback(false, vm.displayMessage(listError)))
                    TextButton(onClick = { vm.retryPendingPutaway() }) { Text("重试加载待上架单据") }
                } else if (vm.pendingOrders.isEmpty()) {
                    Text(if (vm.pendingPutawayHasMore) "本页暂无可作业单据，请加载更多或扫描入库单号" else "当前仓库暂无待上架单据，可直接扫描入库单号", color = PdaMuted, fontSize = 13.sp)
                }
                vm.pendingOrders.forEach { row ->
                    val remaining = row.itemList.sumOf { it.remainingPutaway }
                    val expected = row.itemList.sumOf { it.expectedQty }
                    DocumentCard(
                        typeLabel = "待上架",
                        number = row.no,
                        accent = PdaInbound,
                        status = { StatusChip(row.statusText, statusTone(row.statusKey)) },
                        onClick = { vm.openPendingOrder(row.id) },
                    ) {
                        Text("仓库 ${row.warehouseCode.orEmpty().ifBlank { "—" }} · 待上架 $remaining / 应收 $expected", color = PdaMuted, fontSize = 12.sp)
                    }
                }
                if (vm.pendingPutawayHasMore && listError == null) {
                    TextButton(onClick = { vm.loadPendingPutaway(append = true) }, enabled = !vm.pendingPutawayLoading) { Text("加载更多待上架单据") }
                }
                TextButton(onClick = { vm.loadPendingPutaway() }, enabled = !vm.pendingPutawayLoading) { Text("刷新待上架列表") }
            } else {
                Text("先扫描单号绑定作业入库单", color = PdaMuted, fontSize = 13.sp)
            }
        }
        else {
            DocumentCard(
                typeLabel = "入库单",
                number = order.no,
                accent = PdaInbound,
                status = { StatusChip(order.statusText, statusTone(order.statusKey)) },
            ) {
                KeyValue("仓库", order.warehouseCode.orEmpty())
                KeyValue("件数", "${order.itemList.sumOf { it.actualQty ?: 0 }} / ${order.itemList.sumOf { it.expectedQty }}")
                if (order.receivedCartonCount != null && order.receivedCartonCount > 0) {
                    KeyValue("实收箱数", "${order.receivedCartonCount}")
                }
                if (order.cartonList.isNotEmpty()) KeyValue("外箱", "${order.cartonList.count { it.status == "received" }} / ${order.cartonList.size}")
                TextButton(onClick = { vm.reloadCurrentOrder() }, enabled = !vm.busy && vm.pendingScanCount == 0) { Text("刷新单据") }
                TextButton(onClick = { vm.clearOrder() }, enabled = !vm.busy && vm.pendingScanCount == 0) { Text("换单", color = PdaAccent) }
            }
            if (vm.mode == InboundMode.Receive) {
                if (order.cartonList.isNotEmpty()) {
                    val received = order.cartonList.count { it.status == "received" }
                    Text(
                        "收箱进度 $received / ${order.cartonList.size} · ${order.cartonList.size - received} 箱未确认",
                        color = if (received == order.cartonList.size) PdaOk else PdaWarn,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                if (vm.canConfirmCarton) BigButton("确认箱数 → 清点数量", onClick = { vm.confirmCartonCount() }, enabled = !vm.busy && order.statusKey in setOf("arrived", "receiving"), color = PdaAccent)
                if (order.cartonConfirmation?.ready == true && order.statusKey in setOf("arrived", "receiving") &&
                    PdaApp.instance.session.hasPerm("inbound.qc")) {
                    TextButton(onClick = { vm.continueAfterCartons() }, enabled = !vm.busy && vm.pendingScanCount == 0) {
                        Text("使用已确认箱数，继续清点", color = PdaAccent)
                    }
                }
                if (vm.canConfirmCarton) TextButton(onClick = { vm.openReduction("carton") }, enabled = !vm.busy && vm.pendingScanCount == 0 && maxOf(order.receivedCartonCount ?: 0, vm.scannedCartonCount) > 0 && order.statusKey in setOf("arrived", "receiving"), modifier = Modifier.fillMaxWidth()) { Text("减少已确认箱数", color = PdaWarn) }
            }
            if (order.statusKey == "exception") {
                if (PdaApp.instance.session.hasPerm("inbound.handle_exception")) {
                    BigButton("异常放行", onClick = { vm.showExceptionRelease = true }, enabled = !vm.busy, color = PdaWarn)
                } else {
                    Text("此异常单需由具备「异常放行」权限的主管处理", color = PdaWarn, fontSize = 13.sp)
                }
            }
            if ((vm.mode == InboundMode.Qc || vm.mode == InboundMode.Catalog) && order.itemList.any { (it.actualQty ?: 0) != it.expectedQty }) {
                Text("数量存在差异，提交后须由主管审核放行才能上架", color = PdaWarn, fontSize = 13.sp)
            }
            if (vm.mode == InboundMode.Putaway) PutawayEditor(vm)
            Text("SKU 明细", color = PdaInbound, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            val showInlineMeasure = vm.mode == InboundMode.Qc || vm.mode == InboundMode.Catalog || vm.mode == InboundMode.Receive
            val visibleItems = if (vm.mode == InboundMode.Putaway) {
                order.itemList.filter { (it.actualQty ?: 0) > 0 }
            } else {
                order.itemList
            }
            visibleItems.forEach { item ->
                val selected = item.id == vm.selectedItemId
                Column(
                    Modifier.fillMaxWidth().padding(bottom = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    SkuCard(
                        sku = vm.displaySku(item.skuCode),
                        bound990 = item.bound990,
                        progress = "${item.actualQty ?: 0}/${item.expectedQty}",
                        done = (item.actualQty ?: 0) == item.expectedQty,
                        selected = selected,
                        onClick = {
                            vm.selectedItemId = item.id
                            vm.locationCode = ""
                            vm.putawayQty = item.remainingPutaway.coerceAtLeast(1)
                            vm.lengthCm = item.lengthCm?.takeIf { it > 0 }?.toString().orEmpty()
                            vm.widthCm = item.widthCm?.takeIf { it > 0 }?.toString().orEmpty()
                            vm.heightCm = item.heightCm?.takeIf { it > 0 }?.toString().orEmpty()
                            vm.weightKg = item.weightKg?.takeIf { it > 0 }?.toString().orEmpty()
                        },
                    ) {
                        Text(vm.displayMessage(item.productName.orEmpty()), color = PdaMuted, fontSize = 12.sp)
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(if (vm.mode == InboundMode.Putaway) "待上架 ${item.remainingPutaway} 件" else "已清点 ${item.actualQty ?: 0} 件", color = stageColor, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                            Text("应收 ${item.expectedQty} · 实收 ${item.actualQty ?: 0}", color = PdaMuted, fontSize = 12.sp)
                        }
                        if ((item.actualQty ?: 0) != item.expectedQty) {
                            Text("差异 ${(item.actualQty ?: 0) - item.expectedQty}", color = PdaWarn, fontSize = 12.sp)
                        }
                        item.qcRemark?.takeIf { it.isNotBlank() }?.let {
                            Text(vm.displayMessage(it), color = PdaWarn, fontSize = 12.sp)
                        }
                        if (vm.mode == InboundMode.Qc || vm.mode == InboundMode.Catalog || vm.mode == InboundMode.Putaway) {
                            val putaway = vm.mode == InboundMode.Putaway
                            val canReduce = if (putaway) order.statusKey == "pending_putaway" && (item.putawayQty ?: 0) > 0 else order.statusKey in setOf("arrived", "receiving") && (item.actualQty ?: 0) > 0
                            TextButton(onClick = { vm.openReduction(if (putaway) "putaway" else "qc", item) }, enabled = !vm.busy && vm.pendingScanCount == 0 && canReduce, modifier = Modifier.fillMaxWidth()) { Text(if (putaway) "减少已上架数量" else "减少实收数量", color = PdaWarn) }
                        }
                        if (vm.mode == InboundMode.Putaway && !item.hasMeasuredDims()) {
                            Text("缺少商品尺寸：请转「清点」扫描并测量", color = PdaWarn, fontSize = 12.sp)
                        }
                    }
                    AnimatedVisibility(
                        visible = selected && showInlineMeasure,
                        enter = expandVertically(),
                        exit = shrinkVertically(),
                    ) {
                        QcMeasureEditor(vm)
                    }
                    if (showInlineMeasure) {
                        TextButton(onClick = { vm.openQcIssue(item) }, enabled = !vm.busy) {
                            Text("登记少收 / 超收 / 破损 / 拒收", color = PdaWarn)
                        }
                    }
                }
            }
            if (vm.mode == InboundMode.Qc || vm.mode == InboundMode.Catalog) BigButton("提交清点 → 上架", onClick = { vm.submitQc() }, enabled = !vm.busy && vm.pendingScanCount == 0 && order.statusKey in setOf("arrived", "receiving") && order.itemList.isNotEmpty() && vm.countingCartonBlock == null && PdaApp.instance.session.hasPerm("inbound.qc"), color = PdaInbound)
            if (vm.mode == InboundMode.Putaway) {
                BigButton("确认上架", onClick = { vm.submitPutaway() }, enabled = !vm.busy && vm.pendingScanCount == 0 && vm.selectedItem != null, color = PdaOk)
            }
        }
    }
    }
    if (vm.showExceptionRelease) ExceptionReleaseDialog(vm)
    if (vm.showCartonDifference) CartonDifferenceDialog(vm)
    vm.reductionMode?.let { kind ->
        val item = vm.order?.itemList?.find { it.id == vm.reductionItemId }
        QuantityReductionDialog(
            label = if (kind == "carton") "已确认箱数" else vm.displaySku(item?.skuCode.orEmpty()),
            current = vm.reductionCurrent, unit = if (kind == "carton") "箱" else "件", busy = vm.busy,
            note = when (kind) { "carton" -> "将同步减少箱数；必要时撤回最近确认的箱唛。"; "putaway" -> "从该 SKU 最近一笔上架库位扣回库存，请先核对货物。已完结或锁定库存须交主管处理。"; else -> "减少的是已记录实收，不是每次扫码增量。" },
            onDismiss = { vm.reductionMode = null }, onConfirm = { qty, reason -> vm.confirmReduction(qty, reason) },
        )
    }
    if (vm.showQcDifference) QcDifferenceDialog(vm)
    if (vm.unknownScanCode != null) UnknownBarcodeDialog(vm)
    if (vm.qcIssueItemId != null) QcIssueDialog(vm)
    if (vm.putawayDoneNo != null) {
        AlertDialog(
            onDismissRequest = { vm.finishPutawayDone() },
            title = { Text("上架完成") },
            text = { Text("${vm.putawayDoneNo} 全部 SKU 已上架。", color = PdaMuted, fontSize = 14.sp) },
            confirmButton = {
                TextButton(onClick = { vm.finishPutawayDone() }) { Text("返回上架", color = PdaAccent) }
            },
        )
    }
}

@Composable
private fun QcDifferenceDialog(vm: InboundViewModel) {
    val differences = vm.order?.itemList.orEmpty().filter { (it.actualQty ?: 0) != it.expectedQty }
    val canAccept = false
    val canSubmit = !vm.busy && vm.qcDifferenceReason.trim().length >= 2
    Dialog(
        onDismissRequest = { if (!vm.busy) vm.showQcDifference = false },
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        BoxWithConstraints(Modifier.fillMaxWidth().imePadding().padding(horizontal = 16.dp, vertical = 24.dp)) {
            Surface(
                modifier = Modifier.fillMaxWidth().heightIn(max = maxHeight),
                shape = RoundedCornerShape(16.dp),
                color = PdaSurface,
            ) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("收货数量异常", color = PdaWarn, fontWeight = FontWeight.Bold, fontSize = 20.sp)
                    // Only the body scrolls; actions stay in a single, full-width column.
                    Column(
                        Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        differences.forEach { item ->
                            val actual = item.actualQty ?: 0
                            Column(
                                Modifier.fillMaxWidth().background(PdaSurface2, RoundedCornerShape(10.dp)).padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(vm.displaySku(item.skuCode), color = PdaText, fontWeight = FontWeight.SemiBold)
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    Column(Modifier.weight(1f)) {
                                        Text("应收", color = PdaMuted, fontSize = 12.sp)
                                        Text("${item.expectedQty} 件", color = PdaText, fontWeight = FontWeight.Bold)
                                    }
                                    Column(Modifier.weight(1f)) {
                                        Text("实收", color = PdaMuted, fontSize = 12.sp)
                                        Text("$actual 件", color = PdaText, fontWeight = FontWeight.Bold)
                                    }
                                }
                                Text(
                                    if (actual < item.expectedQty) "少收 ${item.expectedQty - actual} 件" else "超收 ${actual - item.expectedQty} 件",
                                    color = PdaWarn, fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                        Text("未清点完请返回继续清点；确认存在差异后，填写原因再提交。", color = PdaMuted, fontSize = 13.sp)
                        OutlinedTextField(
                            value = vm.qcDifferenceReason,
                            onValueChange = { vm.qcDifferenceReason = it.take(500) },
                            label = { Text("差异原因（必填）") },
                            minLines = 2,
                            maxLines = 3,
                            modifier = Modifier.fillMaxWidth(),
                            colors = fieldColors(),
                        )
                        if (!canAccept) Text("当前账号不能放行差异，请登记异常交主管处理。", color = PdaWarn, fontSize = 12.sp)
                    }
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (canAccept) BigButton("确认差异并提交", enabled = canSubmit, onClick = { vm.confirmQcDifference(true) }, color = PdaWarn)
                        TextButton(modifier = Modifier.fillMaxWidth(), enabled = canSubmit, onClick = { vm.confirmQcDifference(false) }) {
                            Text("登记异常，交主管处理", color = if (canSubmit) PdaWarn else PdaMuted)
                        }
                        TextButton(modifier = Modifier.fillMaxWidth(), enabled = !vm.busy, onClick = { vm.showQcDifference = false }) {
                            Text("返回继续清点", color = if (!vm.busy) PdaAccent else PdaMuted)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ExceptionReleaseDialog(vm: InboundViewModel) {
    AlertDialog(
        onDismissRequest = { if (!vm.busy) vm.showExceptionRelease = false },
        title = { Text("确认异常放行") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("放行后订单将进入待上架。请记录放行依据，系统会保存操作人和原因。", color = PdaMuted, fontSize = 14.sp)
                OutlinedTextField(
                    value = vm.exceptionReason,
                    onValueChange = { vm.exceptionReason = it },
                    label = { Text("放行原因（必填）") },
                    modifier = Modifier.fillMaxWidth(),
                    minLines = 2,
                    colors = fieldColors(),
                )
            }
        },
        confirmButton = {
            TextButton(enabled = !vm.busy && vm.exceptionReason.trim().length in 2..500, onClick = { vm.resolveException(vm.exceptionReason) }) { Text("确认放行", color = PdaWarn) }
        },
        dismissButton = { TextButton(enabled = !vm.busy, onClick = { vm.showExceptionRelease = false }) { Text("取消") } },
    )
}

@Composable
private fun QcMeasureEditor(vm: InboundViewModel) {
    Panel {
        Text("测量尺寸与重量", color = PdaText, fontWeight = FontWeight.Medium, fontSize = 14.sp)
        Text("确认后回写 ERP 商品资料", color = PdaMuted, fontSize = 12.sp)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            DimField("长(cm)", vm.lengthCm) { vm.lengthCm = it.filter { ch -> ch.isDigit() || ch == '.' } }
            DimField("宽(cm)", vm.widthCm) { vm.widthCm = it.filter { ch -> ch.isDigit() || ch == '.' } }
            DimField("高(cm)", vm.heightCm) { vm.heightCm = it.filter { ch -> ch.isDigit() || ch == '.' } }
        }
        OutlinedTextField(
            value = vm.weightKg,
            onValueChange = { vm.weightKg = it.filter { ch -> ch.isDigit() || ch == '.' } },
            label = { Text("重量(kg)") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
            colors = fieldColors(),
        )
        BigButton("保存尺寸", onClick = { vm.saveMeasure() }, enabled = !vm.busy, color = PdaOk)
    }
}

@Composable
private fun PutawayEditor(vm: InboundViewModel) {
    val item = vm.selectedItem
    Panel {
        Text(item?.let { vm.displaySku(it.skuCode) } ?: "先扫 SKU", color = PdaText, fontWeight = FontWeight.Medium)
        if (item != null) {
            Text("本次上架 ${vm.putawayQty} 件 · 剩余 ${item.remainingPutaway} 件", color = PdaMuted, fontSize = 12.sp)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = { vm.putawayQty = 1 }, modifier = Modifier.weight(1f)) { Text("上架 1 件", color = PdaAccent) }
                TextButton(onClick = { vm.putawayQty = item.remainingPutaway.coerceAtLeast(1) }, modifier = Modifier.weight(1f)) { Text("上架全部剩余", color = PdaAccent) }
            }
        }
        OutlinedTextField(value = vm.locationCode, onValueChange = { vm.locationCode = it.uppercase() }, label = { Text("库位") }, enabled = !vm.busy && vm.pendingScanCount == 0, singleLine = true, colors = fieldColors())
        if (item != null && !item.hasMeasuredDims()) {
            Text("需先测体积（cm）", color = PdaWarn, fontSize = 13.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                DimField("长", vm.lengthCm) { vm.lengthCm = it }
                DimField("宽", vm.widthCm) { vm.widthCm = it }
                DimField("高", vm.heightCm) { vm.heightCm = it }
            }
            OutlinedTextField(
                value = vm.weightKg,
                onValueChange = { vm.weightKg = it.filter { ch -> ch.isDigit() || ch == '.' } },
                label = { Text("重量(kg)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                colors = fieldColors(),
            )
            BigButton("保存尺寸", onClick = { vm.saveMeasure() }, enabled = !vm.busy)
        }
    }
}

@Composable
private fun CartonDifferenceDialog(vm: InboundViewModel) {
    val expected = vm.order?.cartonList?.size ?: 0
    AlertDialog(
        onDismissRequest = { if (!vm.busy) vm.showCartonDifference = false },
        title = { Text("确认收箱差异") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("预计 $expected 箱，实际登记 ${vm.cartonCount} 箱。差异必须说明原因后才能继续。", color = PdaWarn, fontSize = 14.sp)
                OutlinedTextField(
                    value = vm.cartonDifferenceReason,
                    onValueChange = { vm.cartonDifferenceReason = it },
                    label = { Text("原因，如少箱、破损、无箱唛") },
                    minLines = 2,
                    modifier = Modifier.fillMaxWidth(),
                    colors = fieldColors(),
                )
            }
        },
        confirmButton = {
            TextButton(
                enabled = !vm.busy && vm.cartonDifferenceReason.trim().length >= 2,
                onClick = { vm.confirmCartonCount(vm.cartonDifferenceReason) },
            ) { Text("登记差异并继续", color = PdaWarn) }
        },
        dismissButton = { TextButton(onClick = { vm.showCartonDifference = false }) { Text("返回核对") } },
    )
}

@Composable
private fun UnknownBarcodeDialog(vm: InboundViewModel) {
    AlertDialog(
        onDismissRequest = { if (!vm.busy) vm.unknownScanCode = null },
        title = { Text("未知条码") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("条码 ${vm.displaySku(vm.unknownScanCode.orEmpty())} 不属于当前入库单。可登记给主管核对，货物先放异常区。", color = PdaWarn, fontSize = 14.sp)
                OutlinedTextField(
                    value = vm.unknownScanRemark,
                    onValueChange = { vm.unknownScanRemark = it },
                    label = { Text("备注（可选）") },
                    modifier = Modifier.fillMaxWidth(),
                    colors = fieldColors(),
                )
            }
        },
        confirmButton = { TextButton(enabled = !vm.busy, onClick = { vm.reportUnknownBarcode() }) { Text("登记异常", color = PdaWarn) } },
        dismissButton = { TextButton(enabled = !vm.busy, onClick = { vm.unknownScanCode = null }) { Text("返回继续清点") } },
    )
}

@Composable
private fun QcIssueDialog(vm: InboundViewModel) {
    val item = vm.order?.itemList?.find { it.id == vm.qcIssueItemId }
    val options = listOf("short" to "少收", "over" to "超收", "damaged" to "破损", "rejected" to "拒收")
    AlertDialog(
        onDismissRequest = { if (!vm.busy) vm.qcIssueItemId = null },
        title = { Text("登记 ${vm.displaySku(item?.skuCode.orEmpty())} 收货差异") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    options.forEach { (key, label) ->
                        TextButton(
                            onClick = { vm.qcIssueType = key },
                            modifier = Modifier.weight(1f).background(
                                if (vm.qcIssueType == key) PdaWarn.copy(alpha = 0.2f) else PdaSurface2,
                                RoundedCornerShape(8.dp),
                            ),
                        ) { Text(label, color = if (vm.qcIssueType == key) PdaWarn else PdaMuted, fontSize = 12.sp) }
                    }
                }
                OutlinedTextField(
                    value = vm.qcIssueQty,
                    onValueChange = { vm.qcIssueQty = it.filter(Char::isDigit).take(6) },
                    label = { Text("最终实收数量（应收 ${item?.expectedQty ?: 0}）") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    modifier = Modifier.fillMaxWidth(),
                    colors = fieldColors(),
                )
                OutlinedTextField(
                    value = vm.qcIssueRemark,
                    onValueChange = { vm.qcIssueRemark = it },
                    label = { Text("差异原因（必填）") },
                    minLines = 2,
                    modifier = Modifier.fillMaxWidth(),
                    colors = fieldColors(),
                )
                if (vm.qcIssueType == "over") Text("超收提交仍需具备差异确认权限。", color = PdaWarn, fontSize = 12.sp)
                if (vm.qcIssueType == "damaged" || vm.qcIssueType == "rejected") Text("破损或拒收会将入库单转为异常，需主管放行。", color = PdaWarn, fontSize = 12.sp)
            }
        },
        confirmButton = { TextButton(onClick = { vm.saveQcIssue() }) { Text("保存差异", color = PdaWarn) } },
        dismissButton = { TextButton(onClick = { vm.qcIssueItemId = null }) { Text("取消") } },
    )
}

@Composable
private fun RowScope.DimField(label: String, value: String, onChange: (String) -> Unit) {
    OutlinedTextField(value = value, onValueChange = onChange, label = { Text(label) }, singleLine = true, modifier = Modifier.weight(1f), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), colors = fieldColors())
}

@Composable
private fun QtyRow(label: String, value: Int, onChange: (Int) -> Unit, onNumberClick: (() -> Unit)? = null) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        QtyButton("−") { onChange(value - 1) }
        Column(
            Modifier.weight(1.2f).then(
                if (onNumberClick != null) Modifier.clickable(onClick = onNumberClick) else Modifier,
            ),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(label, color = PdaMuted, fontSize = 12.sp)
            Text("$value", color = PdaText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
            if (onNumberClick != null) Text("点数字可手填", color = PdaMuted, fontSize = 11.sp)
        }
        QtyButton("+") { onChange(value + 1) }
    }
}

private fun statusTone(status: String) = when (status) {
    "completed", "confirmed" -> "ok"
    "exception" -> "err"
    "arrived", "receiving", "pending_putaway" -> "warn"
    else -> "info"
}
