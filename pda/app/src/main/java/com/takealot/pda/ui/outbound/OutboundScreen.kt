package com.takealot.pda.ui.outbound

import com.takealot.pda.data.mergeWorkListPages

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.takealot.pda.PdaApp
import com.takealot.pda.data.ErpException
import com.takealot.pda.data.outboundOpenFailureMessage
import com.takealot.pda.data.LocalPickLine
import com.takealot.pda.data.OutboundOrder
import com.takealot.pda.data.PdaPickProgress
import com.takealot.pda.data.PdaPickProgressLine
import com.takealot.pda.data.PdaResumeWork
import com.takealot.pda.data.readReviewStartOutcome
import com.takealot.pda.data.outboundStatusLabel
import com.takealot.pda.data.currentPickTask
import com.takealot.pda.data.pickPieceProgress
import com.takealot.pda.data.pickSkuProgress
import com.takealot.pda.data.pickTaskAtLocation
import com.takealot.pda.data.requireUniqueScanSku
import com.takealot.pda.data.reviewLines
import com.takealot.pda.data.sortedPickTasks
import com.takealot.pda.scan.ScanBus
import com.takealot.pda.scan.QueuedScan
import com.takealot.pda.scan.ScanDiagnostics
import com.takealot.pda.ui.components.BigButton
import com.takealot.pda.ui.components.DocumentCard
import com.takealot.pda.ui.components.Feedback
import com.takealot.pda.ui.components.FeedbackBar
import com.takealot.pda.ui.components.KeyValue
import com.takealot.pda.ui.components.Panel
import com.takealot.pda.ui.components.QuantityReductionDialog
import com.takealot.pda.ui.components.ScanField
import com.takealot.pda.ui.components.ScanQueueStatus
import com.takealot.pda.ui.components.ScanReceiptStatus
import com.takealot.pda.ui.components.SkuCard
import com.takealot.pda.ui.components.StatusChip
import com.takealot.pda.ui.components.fieldColors
import com.takealot.pda.ui.theme.PdaAccent
import com.takealot.pda.ui.theme.PdaErr
import com.takealot.pda.ui.theme.PdaMuted
import com.takealot.pda.ui.theme.PdaOk
import com.takealot.pda.ui.theme.PdaOutbound
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaSurface2
import com.takealot.pda.ui.theme.PdaText
import com.takealot.pda.ui.theme.PdaWarn
import com.takealot.pda.ui.i18n.tr
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay

data class OutboundCartonDraft(
    val lengthCm: String = "",
    val widthCm: String = "",
    val heightCm: String = "",
    val grossWeightKg: String = "",
) {
    fun valid() = listOf(lengthCm, widthCm, heightCm, grossWeightKg).all {
        (it.toDoubleOrNull() ?: 0.0) > 0.0
    }

    fun payload() = mapOf(
        "lengthCm" to lengthCm.toDouble(),
        "widthCm" to widthCm.toDouble(),
        "heightCm" to heightCm.toDouble(),
        "grossWeightKg" to grossWeightKg.toDouble(),
    )
}

class OutboundViewModel : ViewModel() {
    private val api get() = PdaApp.instance.api
    private val session get() = PdaApp.instance.session
    var mode by mutableStateOf("pick")
    var scan by mutableStateOf("")
    var list by mutableStateOf<List<OutboundOrder>>(emptyList())
    var order by mutableStateOf<OutboundOrder?>(null)
    var lines by mutableStateOf<List<LocalPickLine>>(emptyList())
    var locationSuggestions by mutableStateOf<Map<Int, List<String>>>(emptyMap())
    var selectedSku by mutableStateOf<String?>(null)
    var scannedPickLocation by mutableStateOf<String?>(null)
    var cartons by mutableStateOf(listOf(OutboundCartonDraft()))
    var trackingNo by mutableStateOf("")
    var carrier by mutableStateOf("")
    var logisticsProduct by mutableStateOf("")
    var feedback by mutableStateOf<Feedback?>(null)
    var lastRejectedScan by mutableStateOf<String?>(null)
    var busy by mutableStateOf(false)
    var pendingScanCount by androidx.compose.runtime.mutableIntStateOf(0)
    var lastReadCode by mutableStateOf("")
    var showShortPickDialog by mutableStateOf(false)
    var shortPickReason by mutableStateOf("")
    var pickExceptionType by mutableStateOf("stock_short")
    var pickCompleteNotice by mutableStateOf(false)
    private var pendingAutoSubmitPick = false
    var unknownScanCode by mutableStateOf<String?>(null)
    var unknownScanRemark by mutableStateOf("")
    var reductionTaskKey by mutableStateOf<String?>(null)
    private val scanQueue = Channel<Pair<QueuedScan, Int?>>(64)

    init {
        viewModelScope.launch {
            for ((queued, queuedOrderId) in scanQueue) {
                while (busy) delay(4)
                pendingScanCount = (pendingScanCount - 1).coerceAtLeast(0)
                if (queuedOrderId != order?.id) {
                    feedback = Feedback(false, "单据已切换，上一单据排队的扫码未录入，请核对后重新扫描")
                    continue
                }
                val started = System.nanoTime()
                val scanMode = mode
                try { runScan(queued.code) } finally { ScanDiagnostics.recordScan(queued, started, "outbound", scanMode) }
            }
        }
    }

    fun bindMode(key: String) {
        lastReadCode = ""
        resetOrderInputs()
        mode = when (key) {
            "review" -> "review"
            "ship" -> "ship"
            else -> "pick"
        }
        feedback = null; scan = ""; order = null; lines = emptyList()
        selectedSku = null; scannedPickLocation = null
        loadList()
        val resume = PdaApp.instance.workJournal.active("outbound", mode) ?: return
        busy = true
        viewModelScope.launch {
            try {
                val detail = api.outboundDetail(resume.orderId)
                PdaApp.instance.workJournal.verifyResumeDetail(resume, detail.id, detail.no, detail.warehouseCode)
                val finished = when (resume.mode) {
                    "pick" -> detail.statusKey in setOf("picked", "reviewing", "pending_relabel", "packed", "shipped", "delivered", "partial_delivered", "delivery_failed", "completed", "cancelled")
                    "review" -> isReviewFinished(detail)
                    else -> detail.statusKey in setOf("shipped", "delivered", "partial_delivered", "delivery_failed", "completed", "cancelled")
                }
                if (finished) {
                    PdaApp.instance.workJournal.completeOutboundStage(resume.orderId, resume.mode)
                    feedback = Feedback(true, "${resume.orderNo} 当前为「${outboundStatusLabel(detail.statusKey)}」，请返回首页选择对应作业")
                    return@launch
                }
                applyOrderDetail(detail)
                if (feedback == null) feedback = Feedback(true, "已恢复 ${resume.orderNo} 的未完成作业")
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "恢复作业失败，请返回首页重试，未完成作业已保留")
            } finally { busy = false }
        }
    }

    var listLoading by mutableStateOf(false)
        private set
    var listError by mutableStateOf<String?>(null)
        private set
    private var listRequest = 0
    private var listNextPage = 1
    var listHasMore by mutableStateOf(false)
        private set

    fun retryList() = loadList(append = listNextPage > 1)

    fun loadList(append: Boolean = false) {
        if (append && (listLoading || !listHasMore)) return
        val request = ++listRequest
        val requestedMode = mode
        val warehouse = session.warehouseCode
        val userId = session.userId
        val token = session.token
        val requestedPage = if (append) listNextPage else 1
        if (!append) { list = emptyList(); listNextPage = 1; listHasMore = false }
        listError = null
        listLoading = true
        fun isCurrent() = request == listRequest && mode == requestedMode &&
            warehouse == session.warehouseCode && userId == session.userId && token == session.token
        viewModelScope.launch {
            try {
                if (warehouse.isBlank()) throw ErpException("请返回首页选择作业仓后重试")
                val statuses = when (requestedMode) {
                    "pick" -> listOf("pending_pick", "picking")
                    "review" -> listOf("picked", "reviewing")
                    else -> listOf("packed")
                }
                val pages = coroutineScope {
                    statuses.map { status ->
                        async {
                            api.outboundList(
                                status = status,
                                pickerId = null,
                                warehouseCode = warehouse,
                                pageSize = 50,
                                page = requestedPage,
                            )
                        }
                    }.awaitAll()
                }
                if (!isCurrent()) return@launch
                if (isCurrent()) {
                    val result = mergeWorkListPages(list, pages, requestedPage, { it.id }) {
                        !it.isProblem && it.warehouseCode == warehouse &&
                            (requestedMode != "pick" || it.statusKey == "pending_pick" || it.pickerId == null || it.pickerId == userId)
                    }
                    list = result.items
                    listNextPage = result.nextPage
                    listHasMore = result.hasMore
                }
            } catch (e: Exception) {
                if (isCurrent()) listError = e.message ?: "加载待作业单据失败"
            } finally {
                if (request == listRequest) listLoading = false
            }
        }
    }

    fun onHardwareScan(code: String) { enqueueScan(code) }
    fun submitScan() {
        enqueueScan(scan)
    }

    fun displaySku(value: String, customerCode: String? = order?.customerCode): String {
        val prefix = customerCode.orEmpty().trim().takeIf { it.isNotEmpty() }?.plus("-") ?: return value
        return if (value.startsWith(prefix, ignoreCase = true) && value.length > prefix.length) value.substring(prefix.length) else value
    }

    private fun enqueueScan(raw: String) {
        if (reductionTaskKey != null) { feedback = Feedback(false, "请先完成减少数量或取消后再扫码"); return }
        val code = raw.trim()
        if (code.isEmpty()) return
        if (busy && order == null) {
            feedback = Feedback(false, "正在读取单据，本次扫码未录入，请等单据打开后重新扫描")
            return
        }
        scan = ""
        pendingScanCount += 1
        if (!scanQueue.trySend(QueuedScan(code) to order?.id).isSuccess) {
            pendingScanCount = (pendingScanCount - 1).coerceAtLeast(0)
            lastRejectedScan = "未计数 · ${displaySku(code)}：扫码队列已满，请重新扫描"
            feedback = Feedback(false, lastRejectedScan!!)
        } else lastReadCode = code
    }

    private suspend fun runScan(code: String) {
        busy = true
        val journal = PdaApp.instance.workJournal
        var recordId: String? = null
        var pickCountApplied = false
        try {
            if (order == null) {
                feedback = Feedback(false, "正在打开 ${displaySku(code)}…", processing = true)
                recordId = journal.beginScan("outbound", mode, code, null, null)
                openByCode(code)
                journal.acknowledge(recordId, feedback?.message)
                return
            }
            if (mode == "ship") {
                throw ErpException("已绑定出库单，请点击确认发运")
            }
            if (mode == "review" && order?.statusKey != "reviewing") {
                throw ErpException("请先确认开始复核")
            }
            if (mode == "pick") {
                val currentTask = lines.currentPickTask()
                    ?: throw ErpException("当前没有待拣任务，请处理异常或等待提交")
                val normalized = code.trim().uppercase()
                if (normalized == currentTask.locationCode.uppercase()) {
                    scannedPickLocation = currentTask.locationCode
                    selectedSku = currentTask.taskKey
                    feedback = Feedback(true, "库位 ${currentTask.locationCode}，请扫描 ${displaySku(currentTask.sku)}")
                    saveProgress()
                    return
                }
                if (lines.any { !it.done && !it.taskKey.endsWith("@SHORT") && it.locationCode.uppercase() == normalized }) {
                    throw ErpException("请扫描当前目标库位 ${currentTask.locationCode}")
                }
                if (scannedPickLocation.isNullOrBlank()) {
                    throw ErpException("请先扫描库位 ${currentTask.locationCode}")
                }
                if (!currentTask.matchesScan(code)) {
                    requireUniqueScanSku(lines.filter { it.matchesScan(code) }.map { it.sku })
                    throw ErpException("当前应拣 ${displaySku(currentTask.sku)}，禁止扫描其他商品")
                }
                val selected = lines.pickTaskAtLocation(scannedPickLocation, code)
                if (selected != null && selected.taskKey == currentTask.taskKey) {
                    val nextQty = nextPickQty(selected.scannedQty, selected.qty)
                    val nextLines = lines.map { if (it.taskKey == selected.taskKey) it.copy(scannedQty = nextQty) else it }
                    saveProgress(nextLines, selected.taskKey)
                    lines = nextLines
                    selectedSku = selected.taskKey
                    pickCountApplied = true
                    val finishedTask = nextQty >= selected.qty
                    val nextTask = nextLines.currentPickTask()
                    if (finishedTask && nextTask != null && !nextTask.locationCode.equals(scannedPickLocation, true)) {
                        scannedPickLocation = null
                    }
                    if (nextTask != null) selectedSku = nextTask.taskKey
                    feedback = Feedback(true, "已拣 $nextQty 件 · ${displaySku(selected.sku)}", pickCounted = true)
                    if (nextLines.filter { !it.taskKey.endsWith("@SHORT") }.all { it.done } && nextLines.none { it.taskKey.endsWith("@SHORT") }) {
                        pendingAutoSubmitPick = true
                    }
                    return
                }
                val skuTask = lines.firstOrNull { !it.done && !it.taskKey.endsWith("@SHORT") && it.matchesScan(code) }
                if (skuTask != null) {
                    throw ErpException("请先扫描库位 ${currentTask.locationCode}，再扫描 ${displaySku(currentTask.sku)}")
                }
                if (lines.any { !it.done && it.taskKey.endsWith("@SHORT") && it.matchesScan(code) }) {
                    throw ErpException("该 SKU 存在库存缺口，请点击「登记短拣」")
                }
                if (lines.any { it.matchesScan(code) }) {
                    throw ErpException("该 SKU 本单已拣完，请扫描下一件或提交拣货")
                }
            } else {
                requireUniqueScanSku(lines.filter { it.matchesScan(code) }.map { it.sku })
                val line = lines.firstOrNull { !it.done && it.matchesScan(code) }
                if (line != null) {
                    val nextQty = (line.scannedQty + 1).coerceAtMost(line.qty)
                    selectedSku = line.taskKey
                    lines = lines.map { if (it.taskKey == line.taskKey) it.copy(scannedQty = nextQty) else it }
                    feedback = Feedback(true, "${displaySku(line.sku)} $nextQty/${line.qty}")
                    saveProgress()
                    return
                }
                if (lines.any { it.matchesScan(code) }) {
                    throw ErpException("该 SKU 已复核完成，请扫描下一件")
                }
            }
            if (lines.any { it.scannedQty > 0 }) {
                throw ErpException("未识别的条码，且当前单据已有扫码进度；如需换单请先提交或点「换单」")
            }
            feedback = Feedback(false, "正在打开 ${displaySku(code)}…", processing = true)
            recordId = journal.beginScan("outbound", mode, code, order?.id, order?.no)
            openByCode(code)
            journal.acknowledge(recordId, feedback?.message)
        } catch (e: Exception) {
            val message = e.message ?: "扫描失败"
            if (order != null && mode == "pick") {
                lastRejectedScan = if (pickCountApplied) "已计数 · ${displaySku(code)}：作业日志保存失败，请勿重复扫描；$message"
                    else "未计数 · ${displaySku(code)}：$message"
                feedback = Feedback(false, lastRejectedScan!!)
            } else feedback = Feedback(false, message)
            if (order != null && mode != "ship" && e.message.orEmpty().contains("未找到出库单")) {
                unknownScanCode = code
                unknownScanRemark = ""
            }
            if (recordId != null) {
                if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message)
                else journal.fail(recordId, feedback?.message)
            }
        }
        finally {
            busy = false
            if (pendingAutoSubmitPick) {
                pendingAutoSubmitPick = false
                submitPick()
            }
        }
    }

    private suspend fun openByCode(code: String) {
        val cached = list.firstOrNull { it.no.equals(code, true) }
        val targetId = if (cached != null && cached.id > 0) {
            cached.id
        } else {
            val page = api.outboundList(keyword = code, warehouseCode = session.warehouseCode.ifBlank { null }, pageSize = 20)
            val match = page.items.orEmpty().firstOrNull { it.no.equals(code, true) }
                ?: throw ErpException("未找到出库单 $code")
            match.id
        }
        loadOrder(targetId)
    }

    fun openOrder(id: Int) {
        if (busy || pendingScanCount > 0) return
        busy = true
        feedback = null
        viewModelScope.launch {
            try { loadOrder(id) }
            catch (e: Exception) {
                feedback = Feedback(false, outboundOpenFailureMessage(order != null, e.message))
            }
            finally { busy = false }
        }
    }

    private suspend fun loadOrder(id: Int) {
        val detail = if (mode == "pick") api.claimPick(id) else api.outboundDetail(id)
        if (detail.id != id) throw ErpException("出库单详情与所选单据不一致，请返回列表刷新后重试")
        applyOrderDetail(detail)
    }

    fun refreshRemainingLocations() {
        val current = order ?: return
        if (mode != "pick" || busy || pendingScanCount > 0) return
        busy = true
        feedback = Feedback(false, "正在刷新剩余库位建议…", processing = true)
        viewModelScope.launch {
            try {
                val suggestions = api.pickSuggestions(current.id).itemList
                val doneByItemId = lines.filter { it.done && !it.taskKey.endsWith("@SHORT") }.groupBy { it.id }
                val rebuilt = mutableListOf<LocalPickLine>()
                val shortages = mutableListOf<String>()
                for (row in suggestions) {
                    val keptDone = doneByItemId[row.id].orEmpty()
                    val alreadyDoneQty = keptDone.sumOf { it.scannedQty }
                    val doneByLoc = keptDone.groupBy { it.locationCode.uppercase() }.mapValues { (_, v) -> v.sumOf { it.scannedQty } }
                    rebuilt.addAll(keptDone)
                    var remainingNeed = (row.qty - alreadyDoneQty).coerceAtLeast(0)
                    if (remainingNeed <= 0) continue
                    for (allocation in row.suggestions.orEmpty()) {
                        if (remainingNeed <= 0) break
                        val loc = allocation.locationCode.orEmpty().trim().uppercase()
                        if (loc.isBlank()) continue
                        val alreadyClaimedHere = doneByLoc[loc] ?: 0
                        val usable = (allocation.available - alreadyClaimedHere).coerceAtLeast(0)
                        if (usable <= 0) continue
                        val take = minOf(remainingNeed, usable)
                        val key = if (rebuilt.any { it.taskKey == "${row.id}@$loc" }) "${row.id}@$loc#R" else "${row.id}@$loc"
                        rebuilt.add(
                            LocalPickLine(
                                id = row.id,
                                sku = row.sku.orEmpty(),
                                productName = row.productName.orEmpty(),
                                qty = take,
                                locationCode = loc,
                                scannedQty = 0,
                                taskKey = key,
                                barcode = row.barcode.orEmpty(),
                                platformBarcode = row.platformBarcode.orEmpty(),
                                customerCode = current.customerCode,
                            ),
                        )
                        remainingNeed -= take
                    }
                    if (remainingNeed > 0) {
                        shortages.add("${displaySku(row.sku.orEmpty(), current.customerCode)} 缺 $remainingNeed")
                        rebuilt.add(
                            LocalPickLine(
                                id = row.id,
                                sku = row.sku.orEmpty(),
                                productName = "${row.productName.orEmpty()}（库存不足）",
                                qty = remainingNeed,
                                locationCode = "库存不足",
                                scannedQty = 0,
                                taskKey = "${row.id}@SHORT",
                                barcode = row.barcode.orEmpty(),
                                platformBarcode = row.platformBarcode.orEmpty(),
                                customerCode = current.customerCode,
                            ),
                        )
                    }
                }
                if (rebuilt.isEmpty()) throw ErpException("暂无可用库位，请确认已完成上架")
                locationSuggestions = suggestions.associate { row -> row.id to row.suggestions.orEmpty().mapNotNull { it.locationCode?.trim()?.uppercase() } }
                lines = rebuilt
                scannedPickLocation = null
                selectedSku = null
                saveProgress(rebuilt, null)
                feedback = if (shortages.isNotEmpty()) {
                    Feedback(false, "已刷新剩余库位，以下 SKU 仍有缺口：${shortages.joinToString("、")}")
                } else {
                    Feedback(true, "已按实时库存刷新剩余库位（已完成行已保留），请先扫新库位继续拣货")
                }
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "刷新库位失败，请重试")
            } finally {
                busy = false
            }
        }
    }

    private fun verifyWorkWarehouse(detail: OutboundOrder) {
        if (session.warehouseCode.isBlank()) throw ErpException("请先在首页选择作业仓")
        if (detail.warehouseCode.isNullOrBlank()) throw ErpException("出库单详情缺少所属仓库，请返回列表刷新后重试")
        if (detail.warehouseCode != session.warehouseCode) {
            throw ErpException("该出库单属于 ${detail.warehouseCode}，当前作业仓为 ${session.warehouseCode}")
        }
    }

    private suspend fun applyOrderDetail(detail: OutboundOrder) {
        verifyWorkWarehouse(detail)
        val nextOrder: OutboundOrder
        var nextLines: List<LocalPickLine>
        var shortageNotice: String? = null
        if (mode == "pick") {
            if (detail.statusKey !in setOf("pending_pick", "picking")) throw ErpException("当前状态「${outboundStatusLabel(detail.statusKey)}」不可拣货")
            nextOrder = detail
            val suggestions = if (detail.itemList.isNotEmpty() && detail.itemList.all { it.suggestedLocations != null }) {
                detail.itemList.map { item ->
                    com.takealot.pda.data.PickSuggestionLine(
                        id = item.id,
                        sku = item.sku,
                        barcode = item.barcode,
                        platformBarcode = item.platformBarcode,
                        productName = item.productName,
                        qty = item.qty,
                        pickedQty = item.pickedQty,
                        locationCode = item.locationCode,
                        suggestions = item.suggestedLocations,
                        uncovered = item.locationUncovered,
                    )
                }
            } else {
                api.pickSuggestions(detail.id).itemList
            }
            val shortages = suggestions.filter { it.uncovered > 0 }
            if (shortages.isNotEmpty()) {
                shortageNotice = "库位库存不足：${shortages.joinToString("、") { "${displaySku(it.sku.orEmpty(), detail.customerCode)} 缺 ${it.uncovered}" }}；可先拣有库存数量，再登记短拣"
            }
            locationSuggestions = suggestions.associate { row -> row.id to row.suggestions.orEmpty().mapNotNull { it.locationCode?.trim()?.uppercase() } }
            nextLines = suggestions.flatMap { row ->
                val allocated = row.suggestions.orEmpty().filter { it.pickQty > 0 }.map { allocation ->
                    val location = allocation.locationCode.orEmpty().trim().uppercase()
                    LocalPickLine(row.id, row.sku.orEmpty(), row.productName.orEmpty(), allocation.pickQty, location, 0, "${row.id}@$location", row.barcode.orEmpty(), row.platformBarcode.orEmpty())
                }
                val shortage = if (row.uncovered > 0) {
                    listOf(LocalPickLine(row.id, row.sku.orEmpty(), "${row.productName.orEmpty()}（库存不足）", row.uncovered, "库存不足", 0, "${row.id}@SHORT", row.barcode.orEmpty(), row.platformBarcode.orEmpty()))
                } else emptyList()
                allocated + shortage
            }
            if (nextLines.isEmpty()) throw ErpException("暂无可执行的库位拣货任务，请先完成上架")
            nextLines = nextLines.sortedPickTasks() + nextLines.filter { it.taskKey.endsWith("@SHORT") }
        } else if (mode == "review") {
            nextOrder = when (detail.statusKey) {
                "picked" -> detail
                "reviewing" -> detail
                else -> throw ErpException("当前状态「${outboundStatusLabel(detail.statusKey)}」不可复核")
            }
            nextLines = nextOrder.reviewLines()
        } else {
            if (detail.statusKey != "packed") throw ErpException("当前状态「${outboundStatusLabel(detail.statusKey)}」不可发运")
            nextOrder = detail
            nextLines = emptyList()
        }
        val saved = PdaApp.instance.workJournal.pickProgress(nextOrder.id, mode)
        if (order?.id != nextOrder.id) resetOrderInputs()
        order = nextOrder
        lines = nextLines.map { it.copy(customerCode = nextOrder.customerCode) }.map { line ->
            saved?.lines?.firstOrNull { it.taskKey == line.taskKey || (it.taskKey.isNullOrBlank() && it.id == line.id) }?.let { progress ->
                line.copy(scannedQty = progress.scannedQty.coerceAtMost(line.qty), locationCode = progress.locationCode)
            } ?: line
        }
        // 每次打开/恢复任务都必须重新扫描实物库位，不能通过点选或历史选择绕过库位校验。
        selectedSku = null
        scannedPickLocation = null
        PdaApp.instance.workJournal.activate(PdaResumeWork("outbound", mode, nextOrder.id, nextOrder.no))
        shortageNotice?.let { feedback = Feedback(false, it) }
    }

    private fun nextPickQty(current: Int, target: Int): Int {
        if (target <= 0) return 0
        return minOf(target, current + 1)
    }

    private fun saveProgress(progressLines: List<LocalPickLine> = lines, selectedTask: String? = selectedSku) {
        val current = order ?: return
        PdaApp.instance.workJournal.savePickProgress(
            PdaPickProgress(
                orderId = current.id,
                mode = mode,
                selectedSku = selectedTask,
                lines = progressLines.map { PdaPickProgressLine(it.id, it.scannedQty, it.locationCode, it.taskKey) },
            ),
        )
    }

    private fun isReviewFinished(order: OutboundOrder) =
        (order.statusKey == "pending_relabel" && !order.reviewedAt.isNullOrBlank()) ||
            order.statusKey in setOf("packed", "shipped", "delivered", "partial_delivered", "delivery_failed", "completed", "cancelled")

    var reviewStartNeedsCheck by mutableStateOf(false)
        private set

    fun startReview() {
        val current = order ?: return
        if (mode != "review" || current.statusKey != "picked" || !canWriteOutbound(current.id)) return
        busy = true
        feedback = null
        val checkOnly = reviewStartNeedsCheck
        reviewStartNeedsCheck = true
        viewModelScope.launch {
            try {
                val latest = readReviewStartOutcome(current, checkOnly,
                    submit = { api.startReview(current.id) },
                    read = { api.outboundDetail(current.id) },
                )
                verifyWorkWarehouse(latest)
                when (latest.statusKey) {
                    "reviewing" -> {
                        applyOrderDetail(latest)
                        feedback = Feedback(true, "已开始复核，请逐件扫描 SKU 或条码")
                    }
                    "picked" -> {
                        order = latest
                        feedback = Feedback(false, "已核对：单据仍为已拣货，可以再次点击「开始复核」")
                    }
                    else -> {
                        val statusLabel = outboundStatusLabel(latest.statusKey)
                        if (isReviewFinished(latest)) {
                            clearOrder()
                            loadList()
                            feedback = Feedback(false, "单据当前为「$statusLabel」，请从待作业列表选择可复核单据")
                        } else {
                            val message = if (latest.statusKey == "pending_relabel") "请在 ERP 完成换标后继续原复核"
                            else "单据当前为「$statusLabel」，请返回首页，待单据恢复后继续原作业"
                            feedback = Feedback(false, message)
                            return@launch
                        }
                    }
                }
                reviewStartNeedsCheck = false
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                feedback = Feedback(false, (e as? ErpException)?.message ?: "暂时无法核对复核状态，请重试")
            } finally { busy = false }
        }
    }

    fun reduceTask(quantity: Int, reason: String) {
        val current = order ?: return
        val key = reductionTaskKey ?: return
        val line = lines.find { it.taskKey == key } ?: return
        if (busy || pendingScanCount > 0 || quantity !in 1..line.scannedQty || reason.trim().length < 2) return
        if ((mode == "pick" && current.statusKey !in setOf("pending_pick", "picking")) || (mode == "review" && current.statusKey != "reviewing")) {
            feedback = Feedback(false, "已提交的作业请交主管处理"); return
        }
        val journal = PdaApp.instance.workJournal
        val recordId = journal.beginScan("outbound", "reduce_$mode", line.sku, current.id, current.no)
        try {
            val next = lines.map { if (it.taskKey == key) it.copy(scannedQty = it.scannedQty - quantity) else it }
            saveProgress(next, key)
            lines = next
            selectedSku = key
            reductionTaskKey = null
            feedback = Feedback(true, "${displaySku(line.sku)} · ${line.locationCode} 已减少 $quantity 件，当前 ${line.scannedQty - quantity}/${line.qty}")
            journal.acknowledge(recordId, "${feedback?.message}；原因：${reason.trim()}")
        } catch (e: Exception) {
            journal.fail(recordId, e.message)
            feedback = Feedback(false, "减少数量记录保存失败，请核对当前数量：${e.message.orEmpty()}")
        }
    }

    private fun canWriteOutbound(orderId: Int): Boolean {
        if (busy || pendingScanCount > 0) {
            feedback = Feedback(false, "请等待当前扫码或操作完成")
            return false
        }
        if (PdaApp.instance.workJournal.pendingRecords().any {
                it.module == "outbound" && it.orderId == orderId && it.state == "pending" && it.retryAction == "post"
            }) {
            feedback = Feedback(false, "本单有原操作待确认，请返回首页打开「待同步记录」，核对原请求后继续")
            return false
        }
        return true
    }

    fun submitPick() {
        val o = order ?: return
        if (!canWriteOutbound(o.id)) return
        if (lines.any { it.locationCode.isBlank() }) { feedback = Feedback(false, "存在未填库位的 SKU"); return }
        if (lines.any { !it.done }) { feedback = Feedback(false, "仍有未完成的库位任务；短拣请标记库存短缺异常"); return }
        busy = true
        viewModelScope.launch {
            val journal = PdaApp.instance.workJournal
            val recordId = journal.beginScan("outbound", "pick_submit", o.no, o.id, o.no)
            try {
                val items = lines.groupBy { it.id }.map { (itemId, tasks) ->
                    mapOf<String, Any?>(
                        "id" to itemId,
                        "allocations" to tasks.map { mapOf("locationCode" to it.locationCode, "qty" to it.qty) },
                    )
                }
                journal.preparePostRetry(recordId, "/outbound/${o.id}/pick", mapOf("pickSource" to "pda", "items" to items))
                val nextStep = api.submitPrepared(recordId) {
                    api.pick(o.id, items, recordId)
                    continueAfterOutbound(o.id, "pick", "${o.no} 拣货完成")
                }
                journal.acknowledge(recordId, "拣货提交成功")
                feedback = Feedback(true, nextStep.ifBlank { "本单拣货完成" })
                pickCompleteNotice = true
                order = null; lines = emptyList(); loadList()
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "拣货失败")
                if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message) else journal.fail(recordId, feedback?.message)
            }
            finally { busy = false }
        }
    }

    fun submitReview() {
        val o = order ?: return
        if (!canWriteOutbound(o.id)) return
        if (lines.any { !it.done }) { feedback = Feedback(false, "请先扫完所有 SKU"); return }
        if (o.omsPreDeduct != null && (cartons.isEmpty() || cartons.any { !it.valid() })) {
            feedback = Feedback(false, "OMS 单请逐箱填写有效长宽高和毛重")
            return
        }
        busy = true
        viewModelScope.launch {
            val journal = PdaApp.instance.workJournal
            val recordId = journal.beginScan("outbound", "pack_submit", o.no, o.id, o.no)
            try {
                val cartonPayload = if (o.omsPreDeduct != null) cartons.map { it.payload() } else emptyList()
                journal.preparePostRetry(recordId, "/outbound/${o.id}/pack", mapOf("reviewSource" to "pda", "cartons" to cartonPayload))
                val nextStep = api.submitPrepared(recordId) {
                    api.pack(o.id, cartonPayload, recordId)
                    continueAfterOutbound(o.id, "review", "${o.no} 复核完成")
                }
                journal.acknowledge(recordId, "复核提交成功")
                feedback = Feedback(true, nextStep)
                order = null; lines = emptyList(); cartons = listOf(OutboundCartonDraft())
                loadList()
            }
            catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "复核失败")
                if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message) else journal.fail(recordId, feedback?.message)
            }
            finally { busy = false }
        }
    }

    fun submitShortPick() {
        val o = order ?: return
        val current = lines.currentPickTask() ?: lines.firstOrNull { !it.done }
        if (current == null) { feedback = Feedback(false, "当前没有短拣数量"); return }
        if (shortPickReason.trim().length < 2) { feedback = Feedback(false, "请填写短拣原因"); return }
        busy = true
        viewModelScope.launch {
            try {
                val result = api.reportPickException(
                    o.id, current.id, current.locationCode, current.scannedQty,
                    pickExceptionType, shortPickReason.trim(),
                )
                showShortPickDialog = false
                shortPickReason = ""
                if (result.get("reallocated")?.asBoolean == true) {
                    busy = false
                    refreshRemainingLocations()
                    feedback = Feedback(true, "已保留已拣数量，请扫描新的目标库位继续拣货")
                } else {
                    list = list.filterNot { it.id == o.id }
                    clearOrder()
                    feedback = Feedback(false, "已登记短拣异常，未解决前禁止整单发货")
                    loadList()
                }
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "登记拣货异常失败")
            } finally { busy = false }
        }
    }

    fun reportUnknownBarcode() {
        val code = unknownScanCode ?: return
        reportProblem("barcode_issue", "未知条码：$code${unknownScanRemark.trim().takeIf { it.isNotBlank() }?.let { "；$it" }.orEmpty()}") {
            unknownScanCode = null
            unknownScanRemark = ""
        }
    }

    private fun reportProblem(problemType: String, remark: String, onSuccess: () -> Unit) {
        val o = order ?: return
        if (!canWriteOutbound(o.id)) return
        busy = true
        viewModelScope.launch {
            val journal = PdaApp.instance.workJournal
            val recordId = journal.beginScan("outbound", "problem_$problemType", o.no, o.id, o.no)
            try {
                journal.preparePostRetry(recordId, "/outbound/${o.id}/problem", mapOf(
                    "markType" to "problem",
                    "problemType" to problemType,
                    "problemRemark" to remark,
                ))
                api.submitPrepared(recordId) { api.setOutboundProblem(o.id, problemType, remark, recordId) }
                journal.acknowledge(recordId, "问题已登记")
                onSuccess()
                feedback = Feedback(true, "问题已登记并转交主管处理")
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "问题登记失败")
                if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message) else journal.fail(recordId, feedback?.message)
            } finally { busy = false }
        }
    }

    fun updateCarton(index: Int, carton: OutboundCartonDraft) {
        cartons = cartons.mapIndexed { i, current -> if (i == index) carton else current }
    }

    fun addCarton() { cartons = cartons + OutboundCartonDraft() }

    fun removeCarton(index: Int) {
        if (cartons.size > 1) cartons = cartons.filterIndexed { i, _ -> i != index }
    }

    fun submitShip() {
        val o = order ?: return
        if (!canWriteOutbound(o.id)) return
        if (mode != "ship" || o.statusKey != "packed") return
        val payload = mapOf(
            "trackingNo" to trackingNo.trim(),
            "carrier" to carrier.trim(),
            "logisticsProduct" to logisticsProduct.trim(),
        )
        busy = true
        feedback = null
        viewModelScope.launch {
            val journal = PdaApp.instance.workJournal
            val recordId = journal.beginScan("outbound", "ship_submit", o.no, o.id, o.no)
            try {
                journal.preparePostRetry(recordId, "/outbound/${o.id}/ship", payload)
                val receipt = api.submitPrepared(recordId) { api.ship(o, payload, recordId) }
                clearOrder()
                journal.acknowledge(recordId, "发运提交成功")
                val next = if (receipt.asJsonObject.get("status").asString == "exception") "；单据存在异常，请联系主管核对" else ""
                feedback = Feedback(true, "${o.no} 发运已确认，OMS 同步完成$next")
                loadList()
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "发运失败")
                if (journal.isRetriable(e)) journal.retainForRetry(recordId, feedback?.message) else journal.fail(recordId, feedback?.message)
            } finally { busy = false }
        }
    }

    private fun resetOrderInputs() {
        reviewStartNeedsCheck = false
        cartons = listOf(OutboundCartonDraft())
        trackingNo = ""
        carrier = ""
        logisticsProduct = ""
        lastRejectedScan = null
        showShortPickDialog = false
        shortPickReason = ""
        unknownScanCode = null
        unknownScanRemark = ""
        reductionTaskKey = null
    }

    fun clearOrder() {
        order?.let { PdaApp.instance.workJournal.completeOutboundStage(it.id, mode) }
        order = null
        lines = emptyList()
        selectedSku = null
        scannedPickLocation = null
        scan = ""
        lastReadCode = ""
        feedback = null
        resetOrderInputs()
    }
}

@Composable
fun OutboundScreen(modeKey: String, onBack: () -> Unit, vm: OutboundViewModel = viewModel()) {
    LaunchedEffect(modeKey) { vm.bindMode(modeKey) }
    LaunchedEffect(Unit) { ScanBus.codes.collect { vm.onHardwareScan(it) } }
    val title = when (vm.mode) {
        "pick" -> tr("pick")
        "review" -> tr("review")
        else -> tr("ship")
    }
    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            TextButton(onClick = onBack) { Text("‹", color = PdaAccent, fontSize = 22.sp) }
            Text(if (vm.mode == "pick") "出库拣货" else title, color = PdaText, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
            if (vm.mode == "pick" && vm.order != null) {
                TextButton(onClick = { vm.showShortPickDialog = true }, enabled = !vm.busy) { Text("异常", color = PdaWarn, fontSize = 16.sp) }
            } else {
                TextButton(onClick = onBack) { Text(tr("back"), color = PdaAccent) }
            }
        }
        val reviewAwaitingStart = vm.mode == "review" && vm.order?.statusKey == "picked"
        val scanLabel = when {
            vm.order == null -> "请扫描出库单号"
            vm.mode == "pick" && vm.scannedPickLocation.isNullOrBlank() -> "请扫描库位"
            vm.mode == "pick" -> "请扫描商品条码"
            vm.mode == "review" -> tr("scan_sku")
            else -> tr("scan_outbound")
        }
        ScanField(
            vm.scan,
            { vm.scan = it },
            { vm.submitScan() },
            scanLabel,
            enabled = !reviewAwaitingStart && (vm.mode != "ship" || vm.order == null),
            autoFocus = vm.unknownScanCode == null && !vm.showShortPickDialog,
            focusNonce = listOf(vm.order?.id, vm.unknownScanCode, vm.showShortPickDialog, reviewAwaitingStart),
        )
        ScanReceiptStatus(vm.displaySku(vm.lastReadCode), vm.busy, vm.pendingScanCount)
        ScanQueueStatus(vm.pendingScanCount, vm.busy)
        FeedbackBar(vm.feedback)
        vm.lastRejectedScan?.let { rejected ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(rejected, color = PdaErr, fontSize = 13.sp, modifier = Modifier.weight(1f))
                TextButton(onClick = { vm.lastRejectedScan = null }) { Text("知道了") }
            }
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            val order = vm.order
            if (order == null) {
                if (vm.mode == "pick") {
                    Text("请扫描出库单号", color = PdaText, fontSize = 28.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 48.dp))
                    if (vm.pickCompleteNotice) Text("本单拣货完成", color = PdaOk, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                } else {
                Text("待作业", color = PdaMuted, fontSize = 13.sp)
                val listError = vm.listError
                if (vm.listLoading) {
                    Text("正在读取待作业单据…", color = PdaMuted, fontSize = 13.sp)
                } else if (listError != null) {
                    FeedbackBar(Feedback(false, listError))
                    TextButton(onClick = { vm.retryList() }) { Text("重试加载待作业单据") }
                } else if (vm.list.isEmpty()) Text(
                    if (vm.listHasMore) "本页暂无可作业单据，请加载更多或扫描出库单号" else "暂无待作业任务，可直接扫描出库单号",
                    color = PdaMuted,
                    fontSize = 13.sp,
                )
                vm.list.forEach { row ->
                    DocumentCard(
                        typeLabel = when (vm.mode) { "pick" -> "拣货单"; "review" -> "复核单"; else -> "发运单" },
                        number = row.no,
                        accent = PdaOutbound,
                        status = { StatusChip(outboundStatusLabel(row.statusKey), "warn") },
                        onClick = { vm.openOrder(row.id) },
                    ) {
                        Text("${row.customerName.orEmpty()} · ${vm.displaySku(row.skuSummary.orEmpty(), row.customerCode).ifBlank { "${row.totalQty} 件" }}", color = PdaMuted, fontSize = 12.sp)
                    }
                }
                if (vm.listHasMore && listError == null) {
                    TextButton(onClick = { vm.loadList(append = true) }, enabled = !vm.listLoading) { Text("加载更多待作业单据") }
                }
                TextButton(onClick = { vm.loadList() }, enabled = !vm.listLoading) { Text("刷新待作业列表") }
                }
            } else if (vm.mode == "pick") {
                val skuProgress = pickSkuProgress(vm.lines)
                val pieceProgress = pickPieceProgress(vm.lines)
                val task = vm.lines.currentPickTask()
                Text("SKU进度  ${skuProgress.first}/${skuProgress.second}", color = PdaText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                Text("已拣件数  ${pieceProgress.first}/${pieceProgress.second}", color = PdaText, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                Text(order.no, color = PdaMuted, fontSize = 14.sp)
                if (task != null) {
                    Text("当前库位", color = PdaMuted, fontSize = 16.sp, modifier = Modifier.padding(top = 12.dp))
                    Text(task.locationCode, color = if (vm.scannedPickLocation.isNullOrBlank()) PdaOutbound else PdaOk, fontSize = 36.sp, fontWeight = FontWeight.Bold)
                    Text("SKU", color = PdaMuted, fontSize = 16.sp)
                    Text(task.sku, color = PdaText, fontSize = 26.sp, fontWeight = FontWeight.Bold)
                    Text("已拣 / 应拣", color = PdaMuted, fontSize = 16.sp)
                    Text("${task.scannedQty} / ${task.qty}", color = PdaOutbound, fontSize = 40.sp, fontWeight = FontWeight.Bold)
                    if (task.scannedQty > 0) Text("✓ 已拣 ${task.scannedQty} 件", color = PdaOk, fontSize = 18.sp)
                } else if (vm.lines.any { it.taskKey.endsWith("@SHORT") }) {
                    Text("存在库存不足任务，请点右上角异常登记", color = PdaWarn, fontSize = 16.sp)
                }
                TextButton(onClick = { vm.clearOrder() }, enabled = !vm.busy && vm.pendingScanCount == 0) { Text("换单", color = PdaAccent) }
            } else {
                DocumentCard(
                    typeLabel = when (vm.mode) { "pick" -> "拣货单"; "review" -> "复核单"; else -> "发运单" },
                    number = order.no,
                    accent = PdaOutbound,
                    status = { StatusChip(outboundStatusLabel(order.statusKey), "warn") },
                ) {
                    KeyValue("客户", order.customerName.orEmpty())
                    KeyValue("仓库", order.warehouseCode.orEmpty())
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        if (vm.mode == "pick" && vm.lines.any { !it.done }) {
                            TextButton(onClick = { vm.refreshRemainingLocations() }, enabled = !vm.busy && vm.pendingScanCount == 0) { Text("刷新剩余库位", color = PdaWarn) }
                        }
                        TextButton(onClick = { vm.clearOrder() }, enabled = !vm.busy && vm.pendingScanCount == 0) { Text("换单", color = PdaAccent) }
                    }
                }
                if (reviewAwaitingStart) {
                    Text("该单已拣货。确认实物与单据一致后，再开始复核；开始后会记录复核人。", color = PdaWarn, fontSize = 13.sp)
                    BigButton(if (vm.reviewStartNeedsCheck) "核对复核状态" else "开始复核", onClick = { vm.startReview() }, enabled = !vm.busy, color = PdaWarn)
                }
                if (vm.mode == "review") {
                    Text("SKU 明细", color = PdaOutbound, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    vm.lines.forEach { line ->
                        SkuCard(
                            sku = vm.displaySku(line.sku),
                            progress = "${line.scannedQty}/${line.qty}",
                            done = line.done,
                            selected = line.taskKey == vm.selectedSku,
                            onClick = {},
                        ) {
                            Text(line.productName, color = PdaMuted, fontSize = 12.sp)
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text("拣货库位", color = PdaMuted, fontSize = 11.sp)
                                Text(line.locationCode.ifBlank { "未填" }, color = PdaText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                            }
                            Text("逐件扫描 SKU 或商品条码，扫满 ${line.qty} 件", color = PdaAccent, fontSize = 12.sp)
                            TextButton(onClick = { vm.reductionTaskKey = line.taskKey }, enabled = !vm.busy && vm.pendingScanCount == 0 && line.scannedQty > 0 && !reviewAwaitingStart, modifier = Modifier.fillMaxWidth()) { Text("减少已扫码数量", color = PdaWarn) }
                        }
                    }
                }
                if (vm.mode == "review" && order.omsPreDeduct != null) {
                    OutboundCartonMeasureEditor(vm)
                }
                when (vm.mode) {
                    "pick" -> {
                        if (vm.busy) Text("正在提交拣货结果…", color = PdaMuted, fontSize = 14.sp)
                    }
                    "review" -> BigButton("提交复核并计算费用", onClick = { vm.submitReview() }, enabled = !vm.busy && !reviewAwaitingStart && vm.lines.isNotEmpty(), color = PdaOk)
                    else -> {
                        Panel {
                            Text("物流信息（可选）", color = PdaOutbound, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                            OutlinedTextField(
                                value = vm.trackingNo,
                                onValueChange = { vm.trackingNo = it },
                                label = { Text("跟踪号") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                                colors = fieldColors(),
                            )
                            OutlinedTextField(
                                value = vm.carrier,
                                onValueChange = { vm.carrier = it },
                                label = { Text("承运商") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                                colors = fieldColors(),
                            )
                            OutlinedTextField(
                                value = vm.logisticsProduct,
                                onValueChange = { vm.logisticsProduct = it },
                                label = { Text("物流产品") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                                colors = fieldColors(),
                            )
                        }
                        Text("确认后将扣减仓库库存，并向 OMS 回传已发运状态和实际费用。", color = PdaWarn, fontSize = 13.sp)
                        BigButton("确认发运", onClick = { vm.submitShip() }, enabled = !vm.busy, color = PdaOk)
                    }
                }
            }
        }
    }
    vm.reductionTaskKey?.let { key ->
        vm.lines.find { it.taskKey == key }?.let { line ->
            QuantityReductionDialog(label = "${vm.displaySku(line.sku)} · ${line.locationCode}", current = line.scannedQty, busy = vm.busy, note = "仅减少本次尚未提交的扫码数量；不会改变应拣或应复核数量。", onDismiss = { vm.reductionTaskKey = null }, onConfirm = { quantity, reason -> vm.reduceTask(quantity, reason) })
        }
    }
    if (vm.showShortPickDialog) ShortPickDialog(vm)
    if (vm.unknownScanCode != null) OutboundUnknownBarcodeDialog(vm)
}

@Composable
private fun ShortPickDialog(vm: OutboundViewModel) {
    val incomplete = vm.lines.filter { !it.done }
    AlertDialog(
        onDismissRequest = { if (!vm.busy) vm.showShortPickDialog = false },
        title = { Text("拣货异常") },
        text = {
            val current = vm.lines.currentPickTask() ?: incomplete.firstOrNull()
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (current != null) {
                    Text("库位：${current.locationCode}", color = PdaText, fontSize = 16.sp)
                    Text("SKU：${current.sku}", color = PdaText, fontSize = 16.sp)
                    Text("应拣：${current.qty}    已拣：${current.scannedQty}", color = PdaWarn, fontSize = 16.sp)
                }
                listOf(
                    "stock_short" to "实物数量不足",
                    "stock_short" to "库位无货",
                    "damaged" to "商品破损",
                    "barcode_issue" to "商品条码无法识别",
                    "wrong_sku" to "库位商品错误",
                    "other" to "其他异常",
                ).forEach { (code, label) ->
                    TextButton(onClick = { vm.pickExceptionType = code; if (vm.shortPickReason.isBlank()) vm.shortPickReason = label }) {
                        Text(if (vm.pickExceptionType == code && vm.shortPickReason == label) "● $label" else "○ $label", color = PdaText)
                    }
                }
                OutlinedTextField(
                    value = vm.shortPickReason,
                    onValueChange = { vm.shortPickReason = it },
                    label = { Text("异常说明") },
                    minLines = 2,
                    modifier = Modifier.fillMaxWidth(),
                    colors = fieldColors(),
                )
            }
        },
        confirmButton = { TextButton(enabled = !vm.busy && vm.shortPickReason.trim().length >= 2, onClick = { vm.submitShortPick() }) { Text("提交异常", color = PdaWarn) } },
        dismissButton = { TextButton(onClick = { vm.showShortPickDialog = false }) { Text("继续拣货") } },
    )
}

@Composable
private fun OutboundUnknownBarcodeDialog(vm: OutboundViewModel) {
    AlertDialog(
        onDismissRequest = { if (!vm.busy) vm.unknownScanCode = null },
        title = { Text("未知条码") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${vm.unknownScanCode.orEmpty()} 不属于当前出库任务。请把实物放到异常区，或登记条码问题。", color = PdaWarn, fontSize = 14.sp)
                OutlinedTextField(
                    value = vm.unknownScanRemark,
                    onValueChange = { vm.unknownScanRemark = it },
                    label = { Text("备注（可选）") },
                    modifier = Modifier.fillMaxWidth(),
                    colors = fieldColors(),
                )
            }
        },
        confirmButton = { TextButton(enabled = !vm.busy, onClick = { vm.reportUnknownBarcode() }) { Text("登记条码异常", color = PdaWarn) } },
        dismissButton = { TextButton(onClick = { vm.unknownScanCode = null }) { Text("返回继续作业") } },
    )
}

@Composable
private fun OutboundCartonMeasureEditor(vm: OutboundViewModel) {
    Panel {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Column {
                Text("外箱实测", color = PdaOutbound, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text("用于按体积重/实重计算实际出库费用", color = PdaMuted, fontSize = 12.sp)
            }
            TextButton(onClick = { vm.addCarton() }) { Text("+ 新增箱", color = PdaAccent) }
        }
        vm.cartons.forEachIndexed { index, carton ->
            Column(
                Modifier.fillMaxWidth().background(PdaSurface2, RoundedCornerShape(8.dp)).padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("第 ${index + 1} 箱", color = PdaText, fontWeight = FontWeight.SemiBold)
                    if (vm.cartons.size > 1) {
                        TextButton(onClick = { vm.removeCarton(index) }) { Text("删除", color = PdaWarn) }
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CartonNumberField("长(cm)", carton.lengthCm, Modifier.weight(1f)) {
                        vm.updateCarton(index, carton.copy(lengthCm = it))
                    }
                    CartonNumberField("宽(cm)", carton.widthCm, Modifier.weight(1f)) {
                        vm.updateCarton(index, carton.copy(widthCm = it))
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CartonNumberField("高(cm)", carton.heightCm, Modifier.weight(1f)) {
                        vm.updateCarton(index, carton.copy(heightCm = it))
                    }
                    CartonNumberField("毛重(kg)", carton.grossWeightKg, Modifier.weight(1f)) {
                        vm.updateCarton(index, carton.copy(grossWeightKg = it))
                    }
                }
            }
        }
    }
}

@Composable
private fun CartonNumberField(
    label: String,
    value: String,
    modifier: Modifier,
    onValueChange: (String) -> Unit,
) {
    OutlinedTextField(
        value = value,
        onValueChange = { raw -> onValueChange(raw.filter { it.isDigit() || it == '.' }) },
        label = { Text(label) },
        singleLine = true,
        modifier = modifier,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
        colors = fieldColors(),
    )
}
