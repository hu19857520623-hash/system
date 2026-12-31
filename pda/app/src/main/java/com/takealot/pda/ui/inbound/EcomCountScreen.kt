package com.takealot.pda.ui.inbound

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.takealot.pda.PdaApp
import com.takealot.pda.data.EcomScanCountResult
import com.takealot.pda.data.EcomVoidedBoxInfo
import com.takealot.pda.data.ErpException
import com.takealot.pda.data.LocalCountDraft
import com.takealot.pda.data.asVoidedBoxInfo
import com.takealot.pda.scan.ScanBus
import com.takealot.pda.ui.components.BigButton
import com.takealot.pda.ui.components.Feedback
import com.takealot.pda.ui.components.FeedbackBar
import com.takealot.pda.ui.components.ScanField
import com.takealot.pda.ui.theme.PdaAccent
import com.takealot.pda.ui.theme.PdaErr
import com.takealot.pda.ui.theme.PdaInbound
import com.takealot.pda.ui.theme.PdaMuted
import com.takealot.pda.ui.theme.PdaOk
import com.takealot.pda.ui.theme.PdaSku
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaSurface2
import com.takealot.pda.ui.theme.PdaText
import com.takealot.pda.ui.theme.PdaWarn
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.UUID

private val ECOM_EXCEPTION_OPTIONS = listOf(
    "mixed_box" to "混装（暂停本箱）",
    "wrong_goods" to "错货（暂停本箱）",
    "damaged" to "破损（暂停本箱）",
    "empty_box" to "空箱（实收 0，禁止上架）",
    "label_damaged" to "外箱标损坏（核实后补打原标）",
)

/**
 * 电商清点：扫外箱标进入清点页 → 保留只读 SKU（隐藏箱码输入与品名）→ 预报数量 → 实收数量（首次留空）
 * → SKU 实测尺寸（首次必填 / 已有历史自动带出锁定并支持重新测量）→ 确认清点。
 * 支持本地+服务端双重断点续作、断网自动保存与联网同步、多人并发交接提醒及独立异常登记。
 */
@Composable
fun EcomCountScreen(onBack: () -> Unit) {
    val api = PdaApp.instance.api
    val session = PdaApp.instance.session
    val store = PdaApp.instance.ecomStore
    val scope = rememberCoroutineScope()

    val allDrafts by store.drafts.collectAsState()
    val pendingDraftCount = allDrafts.count { it.syncState == "pending" }

    var boxScan by remember { mutableStateOf("") }
    var activeBox by remember { mutableStateOf<EcomScanCountResult?>(null) }
    var lockConflictBox by remember { mutableStateOf<EcomScanCountResult?>(null) }
    var voidedBox by remember { mutableStateOf<EcomVoidedBoxInfo?>(null) }
    var voidedReportReqId by remember { mutableStateOf<String?>(null) }
    var actualQtyText by remember { mutableStateOf("") }
    var lengthText by remember { mutableStateOf("") }
    var widthText by remember { mutableStateOf("") }
    var heightText by remember { mutableStateOf("") }
    var remeasure by remember { mutableStateOf(false) }
    var resumedBanner by remember { mutableStateOf(false) }
    var syncNotice by remember { mutableStateOf("") }
    var draftVersion by remember { mutableIntStateOf(0) }
    var cartonVersion by remember { mutableIntStateOf(1) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<Feedback?>(null) }
    var scanFocusTick by remember { mutableIntStateOf(0) }
    var draftSaveJob by remember { mutableStateOf<Job?>(null) }

    // 异常登记弹窗
    var showExceptionDialog by remember { mutableStateOf(false) }
    var selectedExceptionType by remember { mutableStateOf("mixed_box") }
    var exceptionDesc by remember { mutableStateOf("") }

    val qtyFocus = remember { FocusRequester() }
    val lenFocus = remember { FocusRequester() }
    val widFocus = remember { FocusRequester() }
    val hgtFocus = remember { FocusRequester() }

    val warehouseCode = session.warehouseCode

    fun formatDim(v: Double?): String {
        if (v == null || v <= 0.0) return ""
        val asLong = v.toLong()
        return if (v == asLong.toDouble()) asLong.toString() else String.format("%.2f", v).trimEnd('0').trimEnd('.')
    }

    fun cleanDecimal(raw: String): String {
        val filtered = raw.filter { it.isDigit() || it == '.' }
        val parts = filtered.split('.')
        return when {
            parts.size <= 1 -> filtered.take(6)
            else -> "${parts[0].take(6)}.${parts[1].take(2)}"
        }
    }

    fun clearActiveBox() {
        draftSaveJob?.cancel()
        activeBox = null
        actualQtyText = ""
        lengthText = ""
        widthText = ""
        heightText = ""
        remeasure = false
        resumedBanner = false
        syncNotice = ""
        draftVersion = 0
        cartonVersion = 1
        boxScan = ""
        scanFocusTick++
    }

    fun computeStep(qty: String, l: String, w: String, h: String, needDims: Boolean): String {
        if (qty.trim().toIntOrNull() == null) return "qty"
        if (needDims) {
            if ((l.toDoubleOrNull() ?: 0.0) <= 0.0) return "length"
            if ((w.toDoubleOrNull() ?: 0.0) <= 0.0) return "width"
            if ((h.toDoubleOrNull() ?: 0.0) <= 0.0) return "height"
        }
        return "confirm"
    }

    fun persistDraftNow(
        box: EcomScanCountResult,
        qty: String,
        l: String,
        w: String,
        h: String,
        isRemeasure: Boolean,
    ) {
        val needDims = !box.dimensionInfo.hasHistory || isRemeasure
        val step = computeStep(qty, l, w, h, needDims)
        val local = LocalCountDraft(
            boxCode = box.boxCode,
            inboundNo = box.inboundNo,
            sku = box.sku,
            warehouseCode = warehouseCode,
            countedQty = qty.trim().toIntOrNull(),
            lengthCm = l,
            widthCm = w,
            heightCm = h,
            remeasure = isRemeasure,
            currentStep = step,
            operatorId = session.userId,
            deviceId = store.deviceId,
            baseCartonVersion = cartonVersion,
            baseDraftVersion = draftVersion,
            syncState = "pending",
        )
        // 1. 立即写入本地加密持久化（防没电/闪退）
        store.saveDraft(local)
        // 2. 防抖同步至 ERP 服务端
        draftSaveJob?.cancel()
        draftSaveJob = scope.launch {
            delay(350)
            try {
                val res = api.ecomSaveCountDraft(
                    boxCode = box.boxCode,
                    warehouseCode = warehouseCode,
                    countedQty = local.countedQty,
                    lengthCm = l.toDoubleOrNull()?.takeIf { it > 0 },
                    widthCm = w.toDoubleOrNull()?.takeIf { it > 0 },
                    heightCm = h.toDoubleOrNull()?.takeIf { it > 0 },
                    remeasure = isRemeasure,
                    currentStep = step,
                    deviceId = store.deviceId,
                    expectedCartonVersion = cartonVersion,
                    expectedDraftVersion = draftVersion,
                )
                draftVersion = res.draftVersion
                cartonVersion = res.cartonVersion
                store.markDraftSynced(box.boxCode, res.draftVersion, res.cartonVersion)
                syncNotice = ""
            } catch (e: ErpException) {
                if (e.code == 409) {
                    val msg = e.message ?: "该箱进度已被更新，请重新扫描核对"
                    store.markDraftConflict(box.boxCode, msg)
                    syncNotice = msg
                    feedback = Feedback(false, msg)
                } else {
                    syncNotice = "草稿已本地保存，待同步"
                }
            } catch (_: Exception) {
                syncNotice = "网络断开：草稿已本地保存，联网后自动同步"
            }
        }
    }

    fun applyLoadedBox(res: EcomScanCountResult) {
        activeBox = res
        cartonVersion = res.version
        draftVersion = res.draft?.draftVersion ?: 0

        val local = store.getDraft(res.boxCode)
        val serverDraft = res.draft
        // 优先使用服务端最新进度；仅当本机有未同步草稿且版本号不落后时恢复本地未同步内容并提示
        val useLocalPending = local != null && local.syncState == "pending" && local.baseDraftVersion >= (serverDraft?.draftVersion ?: 0)

        when {
            useLocalPending && local != null -> {
                actualQtyText = local.countedQty?.toString() ?: ""
                lengthText = local.lengthCm.ifBlank { formatDim(res.dimensionInfo.lengthCm) }
                widthText = local.widthCm.ifBlank { formatDim(res.dimensionInfo.widthCm) }
                heightText = local.heightCm.ifBlank { formatDim(res.dimensionInfo.heightCm) }
                remeasure = local.remeasure
                resumedBanner = true
                syncNotice = "已恢复本机未同步草稿，正在同步至服务端"
                persistDraftNow(res, actualQtyText, lengthText, widthText, heightText, remeasure)
            }
            serverDraft != null -> {
                actualQtyText = serverDraft.countedQty?.toString() ?: ""
                lengthText = formatDim(serverDraft.lengthCm ?: res.dimensionInfo.lengthCm)
                widthText = formatDim(serverDraft.widthCm ?: res.dimensionInfo.widthCm)
                heightText = formatDim(serverDraft.heightCm ?: res.dimensionInfo.heightCm)
                remeasure = serverDraft.remeasure
                resumedBanner = true
                syncNotice = if (local != null && local.syncState == "pending") {
                    "已读取服务端最新进度，原机旧草稿未覆盖"
                } else ""
            }
            else -> {
                // 首次清点：实收数量默认留空！
                actualQtyText = ""
                lengthText = formatDim(res.dimensionInfo.lengthCm)
                widthText = formatDim(res.dimensionInfo.widthCm)
                heightText = formatDim(res.dimensionInfo.heightCm)
                remeasure = false
                resumedBanner = false
                syncNotice = ""
            }
        }

        // 自动定位到尚未完成的操作步骤
        val needDims = !res.dimensionInfo.hasHistory || remeasure
        val step = computeStep(actualQtyText, lengthText, widthText, heightText, needDims)
        scope.launch {
            delay(80)
            runCatching {
                when (step) {
                    "qty" -> qtyFocus.requestFocus()
                    "length" -> lenFocus.requestFocus()
                    "width" -> widFocus.requestFocus()
                    "height" -> hgtFocus.requestFocus()
                }
            }
        }
    }

    fun scanBoxForCount(rawCode: String, takeover: Boolean = false) {
        val code = rawCode.trim().uppercase()
        if (code.isBlank() || busy) return
        if (warehouseCode.isBlank()) {
            feedback = Feedback(false, "请先在首页选择作业仓库")
            boxScan = ""
            scanFocusTick++
            return
        }
        voidedBox = null
        voidedReportReqId = null
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在读取外箱 $code…", processing = true)
            try {
                val res = api.ecomScanCount(
                    boxCode = code,
                    warehouseCode = warehouseCode,
                    deviceId = store.deviceId,
                    takeover = takeover,
                )
                boxScan = ""
                if (res.lockConflict) {
                    lockConflictBox = res
                    feedback = Feedback(false, res.message.ifBlank { "该箱正在由其他人员清点" })
                    return@launch
                }
                lockConflictBox = null
                applyLoadedBox(res)
                feedback = Feedback(true, if (resumedBanner) "已恢复上次清点进度" else "请核对实收数量")
            } catch (e: Exception) {
                val voidInfo = e.asVoidedBoxInfo()
                if (voidInfo != null) {
                    boxScan = voidInfo.boxCode.ifBlank { code }
                    voidedBox = voidInfo.copy(boxCode = voidInfo.boxCode.ifBlank { code })
                    voidedReportReqId = UUID.randomUUID().toString()
                    feedback = Feedback(false, "✕ 该入库单已作废，禁止清点，请联系仓库主管处理")
                } else {
                    boxScan = ""
                    feedback = Feedback(false, e.message ?: "无法进入清点")
                }
                scanFocusTick++
            } finally {
                busy = false
            }
        }
    }

    fun reportVoidedArrival() {
        val info = voidedBox ?: return
        if (busy) return
        val reqId = voidedReportReqId ?: UUID.randomUUID().toString().also { voidedReportReqId = it }
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在登记异常到货 ${info.boxCode}…", processing = true)
            try {
                val res = api.ecomReportVoidedArrival(
                    boxCode = info.boxCode,
                    warehouseCode = warehouseCode,
                    clientRequestId = reqId,
                )
                voidedBox = null
                voidedReportReqId = null
                boxScan = ""
                feedback = Feedback(true, res.message.ifBlank { "✓ 已登记异常到货并通知主管处理（未增加库存）" })
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "登记异常到货失败")
            } finally {
                busy = false
                scanFocusTick++
            }
        }
    }

    fun confirmCount() {
        val box = activeBox ?: return
        if (busy) return
        val qty = actualQtyText.trim().toIntOrNull()
        if (qty == null || qty < 0) {
            feedback = Feedback(false, "请填写有效的实收数量（非负整数）")
            return
        }
        val needDims = qty > 0 && (!box.dimensionInfo.hasHistory || remeasure)
        val l = lengthText.trim().toDoubleOrNull()
        val w = widthText.trim().toDoubleOrNull()
        val h = heightText.trim().toDoubleOrNull()
        if (needDims && (l == null || l <= 0.0 || w == null || w <= 0.0 || h == null || h <= 0.0)) {
            feedback = Feedback(false, "请填写完整的 SKU 实测长、宽、高（cm，须大于 0）")
            return
        }
        scope.launch {
            busy = true
            draftSaveJob?.cancel()
            feedback = Feedback(true, "正在提交清点确认…", processing = true)
            try {
                val res = api.ecomConfirmCount(
                    boxCode = box.boxCode,
                    warehouseCode = warehouseCode,
                    actualQty = qty,
                    lengthCm = if (needDims) l else null,
                    widthCm = if (needDims) w else null,
                    heightCm = if (needDims) h else null,
                    remeasure = remeasure,
                    expectedVersion = cartonVersion,
                    deviceId = store.deviceId,
                    clientRequestId = UUID.randomUUID().toString(),
                )
                store.removeDraft(box.boxCode)
                clearActiveBox()
                feedback = Feedback(
                    ok = !res.emptyBox,
                    message = if (res.emptyBox) "⚠ ${res.message}" else "✓ ${res.sku} · ${res.message}",
                )
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "清点确认失败")
            } finally {
                busy = false
            }
        }
    }

    fun submitException() {
        val box = activeBox ?: return
        if (busy) return
        scope.launch {
            busy = true
            showExceptionDialog = false
            feedback = Feedback(true, "正在登记异常箱…", processing = true)
            try {
                val res = api.ecomReportBoxException(
                    boxCode = box.boxCode,
                    warehouseCode = warehouseCode,
                    exceptionType = selectedExceptionType,
                    description = exceptionDesc.trim(),
                )
                if (res.blocking) {
                    store.removeDraft(box.boxCode)
                    clearActiveBox()
                }
                exceptionDesc = ""
                feedback = Feedback(true, res.message)
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "异常登记失败")
            } finally {
                busy = false
            }
        }
    }

    // 进入页面时自动同步遗留的离线草稿
    LaunchedEffect(warehouseCode) {
        if (warehouseCode.isNotBlank() && pendingDraftCount > 0) {
            store.syncPendingDrafts(api, warehouseCode, session.userId)
        }
    }

    LaunchedEffect(Unit) {
        ScanBus.codes.collect { code ->
            if (activeBox == null) scanBoxForCount(code)
        }
    }

    // 并发交接确认弹窗
    lockConflictBox?.let { conflict ->
        AlertDialog(
            onDismissRequest = { lockConflictBox = null },
            title = { Text("该箱正在清点中", color = PdaWarn) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("外箱标：${conflict.boxCode}", color = PdaText, fontFamily = FontFamily.Monospace)
                    Text("当前清点人：${conflict.lockedByName ?: "其他作业员"}", color = PdaText)
                    conflict.draft?.let { d ->
                        Text("已同步进度：数量 ${d.countedQty ?: "未填"}，尺寸 ${formatDim(d.lengthCm)}×${formatDim(d.widthCm)}×${formatDim(d.heightCm)}", color = PdaMuted, fontSize = 13.sp)
                    }
                    Text("确认交接后将读取服务端最新进度继续，防止重复或覆盖。", color = PdaMuted, fontSize = 13.sp)
                }
            },
            confirmButton = {
                TextButton(onClick = { scanBoxForCount(conflict.boxCode, takeover = true) }) {
                    Text("确认交接并继续", color = PdaOk, fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { lockConflictBox = null }) { Text("取消", color = PdaMuted) }
            },
        )
    }

    // 简洁异常登记弹窗
    if (showExceptionDialog && activeBox != null) {
        AlertDialog(
            onDismissRequest = { showExceptionDialog = false },
            title = { Text("异常箱登记 · ${activeBox!!.sku}", color = PdaErr) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    ECOM_EXCEPTION_OPTIONS.forEach { (typeKey, label) ->
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            RadioButton(
                                selected = selectedExceptionType == typeKey,
                                onClick = { selectedExceptionType = typeKey },
                            )
                            Text(label, color = PdaText, fontSize = 14.sp)
                        }
                    }
                    OutlinedTextField(
                        value = exceptionDesc,
                        onValueChange = { exceptionDesc = it.take(200) },
                        label = { Text("异常说明（选填）") },
                        singleLine = false,
                        maxLines = 3,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = ::submitException) {
                    Text("提交异常", color = PdaErr, fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showExceptionDialog = false }) { Text("取消", color = PdaMuted) }
            },
        )
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = {
                if (activeBox != null) clearActiveBox() else onBack()
            }) { Text("‹ 返回", color = PdaAccent, fontSize = 16.sp) }
            Text("电商清点", color = PdaInbound, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            if (activeBox != null) {
                TextButton(onClick = { showExceptionDialog = true }, enabled = !busy) {
                    Text("异常登记", color = PdaErr, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                }
            } else {
                Text("", Modifier.width(64.dp))
            }
        }

        if (activeBox == null) {
            // Phase A：扫描外箱标
            if (pendingDraftCount > 0) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .background(PdaWarn.copy(alpha = 0.14f), RoundedCornerShape(10.dp))
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("有 $pendingDraftCount 条离线草稿待同步", color = PdaWarn, fontSize = 13.sp)
                    TextButton(onClick = {
                        scope.launch {
                            val (okCnt, conflictCnt) = store.syncPendingDrafts(api, warehouseCode, session.userId)
                            feedback = Feedback(conflictCnt == 0, "已同步 $okCnt 条，冲突 $conflictCnt 条")
                        }
                    }) { Text("立即同步", color = PdaAccent) }
                }
            }
            Text("请扫描已收货的外箱标", color = PdaText, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            ScanField(
                value = boxScan,
                onValueChange = { boxScan = it },
                onSubmit = { scanBoxForCount(boxScan) },
                label = "扫描外箱标进入清点",
                enabled = !busy,
                autoFocus = true,
                focusNonce = scanFocusTick,
            )
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(PdaSurface, RoundedCornerShape(14.dp))
                    .border(1.dp, PdaSku.copy(alpha = 0.3f), RoundedCornerShape(14.dp))
                    .padding(18.dp),
            ) {
                val shownSku = voidedBox?.sku.orEmpty()
                Text(
                    "SKU：${shownSku.ifBlank { "待扫描" }}",
                    color = if (shownSku.isNotBlank()) PdaSku else PdaMuted,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace,
                )
            }
            voidedBox?.let { info ->
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(PdaErr.copy(alpha = 0.12f), RoundedCornerShape(14.dp))
                        .border(1.5.dp, PdaErr, RoundedCornerShape(14.dp))
                        .padding(16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text("✕ 该入库单已作废", color = PdaErr, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    Text("禁止清点，请联系仓库主管处理（原单：${info.inboundNo}）", color = PdaErr, fontSize = 14.sp, textAlign = TextAlign.Center)
                    BigButton(
                        text = if (busy) "正在登记…" else "登记异常到货",
                        enabled = !busy,
                        color = PdaErr,
                        onClick = { reportVoidedArrival() },
                    )
                }
            }
            if (voidedBox == null) FeedbackBar(feedback)
        } else {
            // Phase B：清点页（隐藏外箱标输入区和商品名称，保留只读 SKU）
            val box = activeBox!!
            Text(
                text = "SKU：${box.sku}",
                color = PdaSku,
                fontSize = 24.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PdaSurface, RoundedCornerShape(12.dp))
                    .border(1.dp, PdaSku.copy(alpha = 0.4f), RoundedCornerShape(12.dp))
                    .padding(horizontal = 16.dp, vertical = 14.dp),
            )

            if (resumedBanner) {
                Text(
                    "✓ 已恢复上次清点进度",
                    color = PdaOk,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PdaOk.copy(alpha = 0.14f), RoundedCornerShape(10.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                )
            }
            if (syncNotice.isNotBlank()) {
                Text(
                    syncNotice,
                    color = PdaWarn,
                    fontSize = 13.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PdaWarn.copy(alpha = 0.14f), RoundedCornerShape(10.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                )
            }

            // 预报数量
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(PdaSurface, RoundedCornerShape(12.dp))
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("预报数量", color = PdaMuted, fontSize = 16.sp)
                Text("${box.forecastQty} 件", color = PdaText, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            }

            // 实收数量（首次默认留空，每次变动即时保存草稿）
            Text("实收数量", color = PdaText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            OutlinedTextField(
                value = actualQtyText,
                onValueChange = { raw ->
                    val cleaned = raw.filter { it.isDigit() }.take(7)
                    actualQtyText = cleaned
                    persistDraftNow(box, cleaned, lengthText, widthText, heightText, remeasure)
                },
                enabled = !busy,
                singleLine = true,
                placeholder = { Text("请填写实际清点件数", color = PdaMuted) },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                textStyle = androidx.compose.ui.text.TextStyle(
                    color = PdaText,
                    fontSize = 26.sp,
                    fontWeight = FontWeight.Bold,
                    textAlign = TextAlign.Center,
                ),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = PdaAccent,
                    unfocusedBorderColor = PdaMuted,
                    focusedContainerColor = PdaSurface,
                    unfocusedContainerColor = PdaSurface,
                    focusedTextColor = PdaText,
                    unfocusedTextColor = PdaText,
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(62.dp)
                    .focusRequester(qtyFocus),
            )

            // SKU 实测尺寸（cm）
            if (box.dimensionInfo.hasHistory && !remeasure) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(PdaSurface, RoundedCornerShape(12.dp))
                        .border(1.dp, PdaOk.copy(alpha = 0.4f), RoundedCornerShape(12.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text("✓ 已有历史实测尺寸", color = PdaOk, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            "${formatDim(box.dimensionInfo.lengthCm)} × ${formatDim(box.dimensionInfo.widthCm)} × ${formatDim(box.dimensionInfo.heightCm)} cm",
                            color = PdaText,
                            fontSize = 19.sp,
                            fontWeight = FontWeight.Bold,
                            fontFamily = FontFamily.Monospace,
                        )
                        OutlinedButton(onClick = {
                            remeasure = true
                            persistDraftNow(box, actualQtyText, lengthText, widthText, heightText, true)
                            scope.launch {
                                delay(50)
                                runCatching { lenFocus.requestFocus() }
                            }
                        }) {
                            Text("重新测量", color = PdaAccent, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            } else {
                Text(
                    if (box.dimensionInfo.state == "partial" && !remeasure) "SKU 实测尺寸（cm · 请补全缺失项）"
                    else if (remeasure) "SKU 重新测量尺寸（cm）"
                    else "SKU 实测尺寸（cm）",
                    color = PdaText,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    DimInput("长", lengthText, lenFocus, !busy, Modifier.weight(1f)) { raw ->
                        val v = cleanDecimal(raw)
                        lengthText = v
                        persistDraftNow(box, actualQtyText, v, widthText, heightText, remeasure)
                    }
                    DimInput("宽", widthText, widFocus, !busy, Modifier.weight(1f)) { raw ->
                        val v = cleanDecimal(raw)
                        widthText = v
                        persistDraftNow(box, actualQtyText, lengthText, v, heightText, remeasure)
                    }
                    DimInput("高", heightText, hgtFocus, !busy, Modifier.weight(1f)) { raw ->
                        val v = cleanDecimal(raw)
                        heightText = v
                        persistDraftNow(box, actualQtyText, lengthText, widthText, v, remeasure)
                    }
                }
            }

            FeedbackBar(feedback)

            val qtyInt = actualQtyText.trim().toIntOrNull()
            val dimsOk = qtyInt == 0 || (box.dimensionInfo.hasHistory && !remeasure) ||
                ((lengthText.toDoubleOrNull() ?: 0.0) > 0.0 &&
                    (widthText.toDoubleOrNull() ?: 0.0) > 0.0 &&
                    (heightText.toDoubleOrNull() ?: 0.0) > 0.0)

            BigButton(
                text = "确认清点",
                color = PdaOk,
                enabled = !busy && qtyInt != null && qtyInt >= 0 && dimsOk,
                onClick = ::confirmCount,
            )
        }
    }
}

@Composable
private fun DimInput(
    label: String,
    value: String,
    focusRequester: FocusRequester,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onValueChange: (String) -> Unit,
) {
    Column(modifier, horizontalAlignment = Alignment.CenterHorizontally) {
        Text(label, color = PdaMuted, fontSize = 13.sp, modifier = Modifier.padding(bottom = 4.dp))
        OutlinedTextField(
            value = value,
            onValueChange = onValueChange,
            enabled = enabled,
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
            textStyle = androidx.compose.ui.text.TextStyle(
                color = PdaText,
                fontSize = 19.sp,
                fontWeight = FontWeight.Bold,
                textAlign = TextAlign.Center,
            ),
            colors = OutlinedTextFieldDefaults.colors(
                focusedBorderColor = PdaAccent,
                unfocusedBorderColor = PdaMuted,
                focusedContainerColor = PdaSurface,
                unfocusedContainerColor = PdaSurface,
                focusedTextColor = PdaText,
                unfocusedTextColor = PdaText,
            ),
            modifier = Modifier
                .fillMaxWidth()
                .height(56.dp)
                .focusRequester(focusRequester),
        )
    }
}
