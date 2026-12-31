package com.takealot.pda.ui.inbound

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.takealot.pda.PdaApp
import com.takealot.pda.data.EcomScanPutawayResult
import com.takealot.pda.data.EcomVoidedBoxInfo
import com.takealot.pda.data.PendingEcomPutaway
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
import com.takealot.pda.ui.theme.PdaSku
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaText
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * 电商上架：仅需两次扫描：
 * ① 扫描外箱标 → 自动显示只读 SKU → ② 扫描库位 → 自动按清点实收整箱上架。
 * 禁止修改上架数量，禁止拆箱上架，无需确认按钮，支持超时/断电防重复入账恢复。
 */
@Composable
fun EcomPutawayScreen(onBack: () -> Unit) {
    val api = PdaApp.instance.api
    val session = PdaApp.instance.session
    val store = PdaApp.instance.ecomStore
    val scope = rememberCoroutineScope()

    var boxScan by remember { mutableStateOf("") }
    var locationScan by remember { mutableStateOf("") }
    var validatedBox by remember { mutableStateOf<EcomScanPutawayResult?>(null) }
    var voidedBox by remember { mutableStateOf<EcomVoidedBoxInfo?>(null) }
    var voidedReportReqId by remember { mutableStateOf<String?>(null) }
    var displaySku by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<Feedback?>(null) }
    var boxFocusTick by remember { mutableIntStateOf(0) }
    var locFocusTick by remember { mutableIntStateOf(0) }

    val warehouseCode = session.warehouseCode

    fun resetForNextBox() {
        validatedBox = null
        boxScan = ""
        locationScan = ""
        boxFocusTick++
    }

    fun scanBox(rawCode: String) {
        val code = rawCode.trim().uppercase()
        if (code.isBlank() || busy) return
        if (warehouseCode.isBlank()) {
            feedback = Feedback(false, "请先在首页选择作业仓库")
            boxScan = ""
            boxFocusTick++
            return
        }
        // 切换箱子时先清除旧 SKU 和已校验状态，避免误认
        validatedBox = null
        voidedBox = null
        voidedReportReqId = null
        displaySku = ""
        locationScan = ""
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在校验外箱 $code…", processing = true)
            try {
                // 若存在断电/超时未确认的上架记录，先查服务端真实状态避免重复入账
                val pending = store.findPendingPutaway(code)
                if (pending != null) {
                    val status = runCatching { api.ecomGetBoxStatus(code) }.getOrNull()
                    if (status?.workStatus == "shelved") {
                        store.clearPendingPutaway(code)
                        displaySku = status.sku
                        boxScan = ""
                        feedback = Feedback(true, "✓ 原上架已完成（库位：${status.locationCode ?: pending.locationCode}），未重复入账")
                        boxFocusTick++
                        return@launch
                    }
                }
                val res = api.ecomScanPutaway(code, warehouseCode)
                validatedBox = res
                displaySku = res.sku
                boxScan = res.boxCode
                feedback = Feedback(true, "校验通过，请扫描库位")
                locFocusTick++
            } catch (e: Exception) {
                validatedBox = null
                val voidInfo = e.asVoidedBoxInfo()
                if (voidInfo != null) {
                    boxScan = voidInfo.boxCode.ifBlank { code }
                    displaySku = voidInfo.sku
                    voidedBox = voidInfo.copy(boxCode = voidInfo.boxCode.ifBlank { code })
                    voidedReportReqId = UUID.randomUUID().toString()
                    feedback = Feedback(false, "✕ 该入库单已作废，禁止上架，请联系仓库主管处理")
                } else {
                    displaySku = ""
                    boxScan = ""
                    feedback = Feedback(false, e.message ?: "外箱校验失败")
                }
                boxFocusTick++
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
                boxFocusTick++
            }
        }
    }

    fun scanLocation(rawLoc: String) {
        val box = validatedBox ?: return
        val loc = rawLoc.trim().uppercase()
        if (loc.isBlank() || busy) return
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在整箱上架至 $loc…", processing = true)
            val existingPending = store.findPendingPutaway(box.boxCode)
                ?.takeIf { it.locationCode.equals(loc, ignoreCase = true) }
            val reqId = existingPending?.clientRequestId ?: UUID.randomUUID().toString()
            // 先落盘幂等请求标识，断电或超时后重试只记一次库存
            store.savePendingPutaway(
                PendingEcomPutaway(
                    clientRequestId = reqId,
                    boxCode = box.boxCode,
                    locationCode = loc,
                    warehouseCode = warehouseCode,
                    sku = box.sku,
                    expectedVersion = box.version,
                )
            )
            try {
                val res = api.ecomPutawayBox(
                    boxCode = box.boxCode,
                    locationCode = loc,
                    warehouseCode = warehouseCode,
                    expectedVersion = box.version,
                    clientRequestId = reqId,
                )
                store.clearPendingPutaway(box.boxCode)
                displaySku = res.sku
                resetForNextBox()
                feedback = Feedback(true, "✓ 上架成功（${res.locationCode} · ${res.putawayQty} 件）")
            } catch (e: Exception) {
                // 超时/断网时先核查服务端是否已成功入账
                val check = runCatching { api.ecomGetBoxStatus(box.boxCode) }.getOrNull()
                if (check?.workStatus == "shelved") {
                    store.clearPendingPutaway(box.boxCode)
                    displaySku = check.sku
                    resetForNextBox()
                    feedback = Feedback(true, "✓ 上架成功（${check.locationCode ?: loc}），已核对未重复入账")
                } else {
                    locationScan = ""
                    feedback = Feedback(false, e.message ?: "库位校验或上架失败")
                    locFocusTick++
                }
            } finally {
                busy = false
            }
        }
    }

    LaunchedEffect(Unit) {
        ScanBus.codes.collect { code ->
            if (validatedBox == null) scanBox(code) else scanLocation(code)
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = onBack) { Text("‹ 返回", color = PdaAccent, fontSize = 16.sp) }
            Text("电商上架", color = PdaInbound, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            Text("", Modifier.width(48.dp))
        }

        // ① 扫描外箱标
        Text("① 扫描外箱标", color = PdaText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        ScanField(
            value = boxScan,
            onValueChange = { boxScan = it },
            onSubmit = { scanBox(boxScan) },
            label = "请扫描外箱标",
            enabled = !busy,
            autoFocus = validatedBox == null,
            focusNonce = boxFocusTick,
        )

        // 只读 SKU 编码
        Column(
            Modifier
                .fillMaxWidth()
                .background(PdaSurface, RoundedCornerShape(14.dp))
                .border(1.dp, PdaSku.copy(alpha = 0.35f), RoundedCornerShape(14.dp))
                .padding(horizontal = 16.dp, vertical = 16.dp),
        ) {
            Text(
                text = "SKU：${displaySku.ifBlank { "待扫描" }}",
                color = if (displaySku.isNotBlank()) PdaSku else PdaMuted,
                fontSize = 24.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
            )
        }

        // ② 扫描库位（初始禁用，校验外箱通过后自动解锁聚焦）
        Text(
            "② 扫描库位",
            color = if (validatedBox != null) PdaText else PdaMuted,
            fontSize = 16.sp,
            fontWeight = FontWeight.SemiBold,
        )
        ScanField(
            value = locationScan,
            onValueChange = { locationScan = it },
            onSubmit = { scanLocation(locationScan) },
            label = if (validatedBox != null) "请扫描库位（自动整箱上架）" else "请先扫描已清点的外箱标",
            enabled = !busy && validatedBox != null,
            autoFocus = validatedBox != null,
            focusNonce = locFocusTick,
        )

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
                Text("禁止上架，请联系仓库主管处理（原单：${info.inboundNo}）", color = PdaErr, fontSize = 14.sp, textAlign = TextAlign.Center)
                BigButton(
                    text = if (busy) "正在登记…" else "登记异常到货",
                    enabled = !busy,
                    color = PdaErr,
                    onClick = { reportVoidedArrival() },
                )
            }
        }

        if (voidedBox == null) FeedbackBar(feedback)
    }
}
