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
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.takealot.pda.PdaApp
import com.takealot.pda.data.BoundPalletTask
import com.takealot.pda.data.InboundItem
import com.takealot.pda.data.InboundOrder
import com.takealot.pda.data.itemForScan
import com.takealot.pda.scan.ScanBus
import com.takealot.pda.ui.components.Feedback
import com.takealot.pda.ui.components.FeedbackBar
import com.takealot.pda.ui.components.ScanField
import com.takealot.pda.ui.theme.PdaAccent
import com.takealot.pda.ui.theme.PdaInbound
import com.takealot.pda.ui.theme.PdaMuted
import com.takealot.pda.ui.theme.PdaOk
import com.takealot.pda.ui.theme.PdaSku
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaSurface2
import com.takealot.pda.ui.theme.PdaText
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * 货盘上架：独立于电商上架，仅保留三个步骤：
 * ① 扫描 SKU → ② 输入上架数量 → ③ 扫描库位（自动上架，无需确认按钮）。
 * 支持同一 SKU 分批上架到多个库位，无需长宽高。
 */
@Composable
fun PalletPutawayScreen(onBack: () -> Unit) {
    val api = PdaApp.instance.api
    val session = PdaApp.instance.session
    val store = PdaApp.instance.ecomStore
    val scope = rememberCoroutineScope()

    var order by remember { mutableStateOf<InboundOrder?>(null) }
    var orderScan by remember { mutableStateOf("") }
    var skuInput by remember { mutableStateOf("") }
    var selectedItem by remember { mutableStateOf<InboundItem?>(null) }
    var qtyText by remember { mutableStateOf("") }
    var locationScan by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<Feedback?>(null) }
    var skuFocusTick by remember { mutableIntStateOf(0) }
    var locFocusTick by remember { mutableIntStateOf(0) }
    val qtyFocusRequester = remember { FocusRequester() }

    val warehouseCode = session.warehouseCode
    val remaining = selectedItem?.let { ((it.actualQty ?: 0) - (it.putawayQty ?: 0)).coerceAtLeast(0) } ?: 0
    val parsedQty = qtyText.trim().toIntOrNull()
    val qtyValid = selectedItem != null && parsedQty != null && parsedQty > 0 && parsedQty <= remaining

    fun clearStepInputs() {
        skuInput = ""
        selectedItem = null
        qtyText = ""
        locationScan = ""
        skuFocusTick++
    }

    fun switchOrder() {
        order = null
        orderScan = ""
        clearStepInputs()
        feedback = null
        store.clearBoundPallet()
    }

    fun bindPalletOrder(rawCode: String) {
        val code = rawCode.trim()
        if (code.isBlank() || busy) return
        if (warehouseCode.isBlank()) {
            feedback = Feedback(false, "请先在首页选择作业仓库")
            return
        }
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在读取货盘上架任务…", processing = true)
            try {
                val id = api.lookupInboundId(code, warehouseCode)
                val detail = api.inboundDetail(id)
                if (detail.status != "pending_putaway") {
                    feedback = Feedback(false, "入库单 ${detail.no} 当前状态不可上架，请先完成货盘确认收货")
                    orderScan = ""
                    return@launch
                }
                order = detail
                orderScan = ""
                clearStepInputs()
                store.saveBoundPallet(
                    BoundPalletTask(
                        inboundId = detail.id,
                        inboundNo = detail.no,
                        warehouseCode = warehouseCode,
                        operatorId = session.userId,
                    )
                )
                feedback = Feedback(true, "已载入货盘单 ${detail.no}，请扫描 SKU")
            } catch (e: Exception) {
                orderScan = ""
                feedback = Feedback(false, e.message ?: "未找到匹配的货盘待上架入库单")
            } finally {
                busy = false
            }
        }
    }

    fun onSkuScanned(rawCode: String) {
        val current = order ?: return
        val code = rawCode.trim()
        if (code.isBlank() || busy) return
        val matched = current.itemForScan(code)
        if (matched == null) {
            skuInput = ""
            selectedItem = null
            qtyText = ""
            locationScan = ""
            feedback = Feedback(false, "SKU $code 不属于当前入库单 ${current.no}")
            skuFocusTick++
            return
        }
        val rem = ((matched.actualQty ?: 0) - (matched.putawayQty ?: 0)).coerceAtLeast(0)
        if (rem <= 0) {
            skuInput = ""
            selectedItem = null
            qtyText = ""
            locationScan = ""
            feedback = Feedback(false, "SKU ${matched.skuCode} 已全部上架完成，待上架为 0")
            skuFocusTick++
            return
        }
        selectedItem = matched
        skuInput = matched.skuCode
        qtyText = ""
        locationScan = ""
        feedback = Feedback(true, "已识别 SKU ${matched.skuCode}，待上架 $rem 件")
        scope.launch {
            delay(50)
            runCatching { qtyFocusRequester.requestFocus() }
        }
    }

    fun onLocationScanned(rawLoc: String) {
        val current = order ?: return
        val item = selectedItem
        val loc = rawLoc.trim().uppercase()
        if (loc.isBlank() || busy) return
        if (item == null) {
            feedback = Feedback(false, "请先扫描 SKU")
            locationScan = ""
            return
        }
        val qty = qtyText.trim().toIntOrNull()
        val rem = ((item.actualQty ?: 0) - (item.putawayQty ?: 0)).coerceAtLeast(0)
        if (qty == null || qty <= 0 || qty > rem) {
            feedback = Feedback(false, "上架数量须为 1 ~ $rem 之间的正整数")
            locationScan = ""
            return
        }
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在上架 ${item.skuCode} × $qty → $loc…", processing = true)
            try {
                val latest = api.inboundDetail(current.id)
                api.putaway(
                    order = latest,
                    body = mapOf(
                        "expectedVersion" to latest.measurementVersion.orEmpty(),
                        "items" to listOf(
                            mapOf(
                                "inboundItemId" to item.id,
                                "lines" to listOf(mapOf("locationCode" to loc, "qty" to qty)),
                            )
                        ),
                    ),
                    clientRequestId = UUID.randomUUID().toString(),
                )
                val refreshed = api.inboundDetail(latest.id)
                val newItem = refreshed.itemList.find { it.id == item.id }
                val newRem = newItem?.let { ((it.actualQty ?: 0) - (it.putawayQty ?: 0)).coerceAtLeast(0) } ?: 0
                order = refreshed
                // 上架成功后清空本次操作，保留当前入库单
                clearStepInputs()
                feedback = if (refreshed.status == "completed") {
                    Feedback(true, "✓ 上架成功（${item.skuCode} × $qty → $loc），本单已全部上架完成")
                } else {
                    Feedback(true, "✓ 上架成功（${item.skuCode} × $qty → $loc，剩余 $newRem 件）")
                }
            } catch (e: Exception) {
                locationScan = ""
                feedback = Feedback(false, e.message ?: "上架失败，请核对库位")
                locFocusTick++
            } finally {
                busy = false
            }
        }
    }

    // 启动时沿用已绑定的货盘入库单
    LaunchedEffect(warehouseCode) {
        val saved = store.getBoundPallet(warehouseCode, session.userId)
        if (saved != null && order == null) {
            runCatching { api.inboundDetail(saved.inboundId) }.onSuccess { detail ->
                if (detail.status == "pending_putaway") {
                    order = detail
                }
            }
        }
    }

    // 监听实体扫描按键广播
    LaunchedEffect(Unit) {
        ScanBus.codes.collect { code ->
            when {
                order == null -> bindPalletOrder(code)
                selectedItem == null -> onSkuScanned(code)
                qtyValid -> onLocationScanned(code)
                else -> onSkuScanned(code)
            }
        }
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
            TextButton(onClick = onBack) { Text("‹ 返回", color = PdaAccent, fontSize = 16.sp) }
            Text("货盘上架", color = PdaInbound, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            if (order != null) {
                TextButton(onClick = ::switchOrder, enabled = !busy) {
                    Text("换单", color = PdaAccent, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                }
            } else {
                Text("", Modifier.width(48.dp))
            }
        }

        if (order == null) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(PdaSurface, RoundedCornerShape(14.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("请先扫描或确定货盘入库单", color = PdaText, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                ScanField(
                    value = orderScan,
                    onValueChange = { orderScan = it },
                    onSubmit = { bindPalletOrder(orderScan) },
                    label = "请扫描入库单号",
                    enabled = !busy,
                    autoFocus = true,
                    focusNonce = skuFocusTick,
                )
            }
            FeedbackBar(feedback)
        } else {
            // ① 扫描 SKU
            Text("① 扫描 SKU", color = PdaText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            ScanField(
                value = skuInput,
                onValueChange = { skuInput = it },
                onSubmit = { onSkuScanned(skuInput) },
                label = "请扫描 SKU",
                enabled = !busy,
                autoFocus = selectedItem == null,
                focusNonce = skuFocusTick,
            )

            // 持续显示 SKU 及待上架数量
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(PdaSurface, RoundedCornerShape(12.dp))
                    .border(1.dp, PdaSku.copy(alpha = 0.35f), RoundedCornerShape(12.dp))
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column {
                    Text("当前 SKU", color = PdaMuted, fontSize = 12.sp)
                    Text(
                        text = selectedItem?.skuCode ?: "待扫描",
                        color = PdaSku,
                        fontSize = 20.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace,
                    )
                }
                Column(horizontalAlignment = Alignment.End) {
                    Text("待上架", color = PdaMuted, fontSize = 12.sp)
                    Text(
                        text = if (selectedItem != null) "$remaining 件" else "—",
                        color = PdaOk,
                        fontSize = 22.sp,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }

            // ② 输入上架数量（未扫 SKU 时禁用）
            Text("② 输入上架数量", color = if (selectedItem != null) PdaText else PdaMuted, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            OutlinedTextField(
                value = qtyText,
                onValueChange = { raw -> qtyText = raw.filter { it.isDigit() }.take(7) },
                enabled = !busy && selectedItem != null,
                singleLine = true,
                placeholder = { Text(if (selectedItem != null) "输入 1 ~ $remaining" else "请先扫描 SKU", color = PdaMuted) },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Next),
                keyboardActions = KeyboardActions(onNext = {
                    if (qtyValid) locFocusTick++
                    else if (selectedItem != null) feedback = Feedback(false, "上架数量须为 1 ~ $remaining 之间的正整数")
                }),
                textStyle = androidx.compose.ui.text.TextStyle(
                    color = PdaText,
                    fontSize = 24.sp,
                    fontWeight = FontWeight.Bold,
                    textAlign = TextAlign.Center,
                ),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = PdaAccent,
                    unfocusedBorderColor = PdaMuted,
                    disabledBorderColor = PdaMuted.copy(alpha = 0.25f),
                    focusedContainerColor = PdaSurface,
                    unfocusedContainerColor = PdaSurface,
                    disabledContainerColor = PdaSurface2,
                    focusedTextColor = PdaText,
                    unfocusedTextColor = PdaText,
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(60.dp)
                    .focusRequester(qtyFocusRequester),
            )
            if (selectedItem != null && parsedQty != null && parsedQty > remaining) {
                Text("超出剩余待上架数量（最多 $remaining 件）", color = com.takealot.pda.ui.theme.PdaErr, fontSize = 13.sp)
            }

            // ③ 扫描库位（未填有效数量时禁用；扫库位后自动完成上架，无需确认按钮）
            Text("③ 扫描库位", color = if (qtyValid) PdaText else PdaMuted, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            ScanField(
                value = locationScan,
                onValueChange = { locationScan = it },
                onSubmit = { onLocationScanned(locationScan) },
                label = if (qtyValid) "请扫描库位（扫完自动上架）" else "请先输入有效上架数量",
                enabled = !busy && qtyValid,
                autoFocus = qtyValid,
                focusNonce = locFocusTick,
            )

            FeedbackBar(feedback)
        }
    }
}
