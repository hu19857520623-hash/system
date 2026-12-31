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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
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
import com.takealot.pda.ui.components.BigButton
import com.takealot.pda.ui.components.Feedback
import com.takealot.pda.ui.components.FeedbackBar
import com.takealot.pda.ui.components.QtyButton
import com.takealot.pda.ui.components.ScanField
import com.takealot.pda.ui.theme.PdaAccent
import com.takealot.pda.ui.theme.PdaInbound
import com.takealot.pda.ui.theme.PdaMuted
import com.takealot.pda.ui.theme.PdaOk
import com.takealot.pda.ui.theme.PdaSku
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaSurface2
import com.takealot.pda.ui.theme.PdaText
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * 货盘入库：绑定入库单 → 扫描 SKU（支持逐件+批量录入，批量数量自动归1）→ 确认收货进入待上架。
 * 全流程取消 SKU 长宽高填写及校验。
 */
@Composable
fun PalletReceiveScreen(onBack: () -> Unit) {
    val api = PdaApp.instance.api
    val session = PdaApp.instance.session
    val store = PdaApp.instance.ecomStore
    val scope = rememberCoroutineScope()

    var order by remember { mutableStateOf<InboundOrder?>(null) }
    var orderScan by remember { mutableStateOf("") }
    var skuScan by remember { mutableStateOf("") }
    var batchQtyText by remember { mutableStateOf("1") }
    var activeItem by remember { mutableStateOf<InboundItem?>(null) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<Feedback?>(null) }
    var focusTick by remember { mutableIntStateOf(0) }

    val warehouseCode = session.warehouseCode

    fun parseBatchQty(): Int = batchQtyText.trim().toIntOrNull()?.takeIf { it > 0 } ?: 1

    fun switchOrder() {
        order = null
        activeItem = null
        orderScan = ""
        skuScan = ""
        batchQtyText = "1"
        feedback = null
        store.clearBoundPallet()
        focusTick++
    }

    fun bindOrder(rawCode: String) {
        val code = rawCode.trim()
        if (code.isBlank() || busy) return
        if (warehouseCode.isBlank()) {
            feedback = Feedback(false, "请先在首页选择作业仓库")
            return
        }
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在校验货盘入库单…", processing = true)
            try {
                val bound = api.bindCatalogInbound(code, warehouseCode)
                if (bound.status in setOf("completed", "confirmed", "cancelled")) {
                    feedback = Feedback(false, "入库单 ${bound.no} 已完结或已作废，禁止继续收货")
                    orderScan = ""
                    focusTick++
                    return@launch
                }
                order = bound
                activeItem = null
                orderScan = ""
                skuScan = ""
                batchQtyText = "1"
                store.saveBoundPallet(
                    BoundPalletTask(
                        inboundId = bound.id,
                        inboundNo = bound.no,
                        warehouseCode = warehouseCode,
                        operatorId = session.userId,
                    )
                )
                feedback = Feedback(true, "已绑定货盘入库单 ${bound.no}")
                focusTick++
            } catch (e: Exception) {
                orderScan = ""
                feedback = Feedback(false, e.message ?: "入库单绑定失败")
                focusTick++
            } finally {
                busy = false
            }
        }
    }

    fun scanSku(rawCode: String) {
        val current = order ?: return
        val code = rawCode.trim()
        if (code.isBlank() || busy) return
        val qty = batchQtyText.trim().toIntOrNull()
        if (qty == null || qty <= 0) {
            feedback = Feedback(false, "批量录入数量须为正整数")
            return
        }
        val matched = current.itemForScan(code)
        if (matched == null) {
            skuScan = ""
            feedback = Feedback(false, "商品 $code 不属于当前入库单 ${current.no}")
            focusTick++
            return
        }
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在累计 ${matched.skuCode} +$qty 件…", processing = true)
            try {
                val reqId = UUID.randomUUID().toString()
                api.scanQc(
                    id = current.id,
                    orderNo = current.no,
                    scanCode = matched.skuCode,
                    increment = qty,
                    clientRequestId = reqId,
                    catalogCount = true,
                    expectedSku = matched.skuCode,
                )
                val refreshed = api.inboundDetail(current.id)
                order = refreshed
                activeItem = refreshed.itemList.find { it.id == matched.id } ?: matched
                skuScan = ""
                // 扫描成功后批量数量自动恢复为 1
                batchQtyText = "1"
                val nowActual = activeItem?.actualQty ?: ((matched.actualQty ?: 0) + qty)
                feedback = Feedback(true, "已收 ${matched.skuCode} +$qty 件（累计 $nowActual 件）")
                focusTick++
            } catch (e: Exception) {
                skuScan = ""
                feedback = Feedback(false, e.message ?: "扫码收货失败")
                focusTick++
            } finally {
                busy = false
            }
        }
    }

    fun confirmReceipt() {
        val current = order ?: return
        if (busy) return
        val totalActual = current.itemList.sumOf { it.actualQty ?: 0 }
        if (totalActual <= 0) {
            feedback = Feedback(false, "请先扫描 SKU 累计实收数量后再确认收货")
            return
        }
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在确认收货并进入待上架…", processing = true)
            try {
                val latest = api.inboundDetail(current.id)
                val itemsBody = latest.itemList.map { item ->
                    mapOf(
                        "id" to item.id,
                        "sku" to item.skuCode,
                        "actualQty" to (item.actualQty ?: 0),
                        "qcStatus" to "pass",
                    )
                }
                api.submitQc(
                    id = latest.id,
                    body = mapOf(
                        "expectedVersion" to latest.receivingVersion.orEmpty(),
                        "catalogCount" to true,
                        "acceptDiff" to true,
                        "items" to itemsBody,
                    ),
                    clientRequestId = UUID.randomUUID().toString(),
                )
                val updated = api.inboundDetail(latest.id)
                order = updated
                store.saveBoundPallet(
                    BoundPalletTask(
                        inboundId = updated.id,
                        inboundNo = updated.no,
                        warehouseCode = warehouseCode,
                        operatorId = session.userId,
                    )
                )
                feedback = Feedback(true, "✓ 确认收货成功，已进入待上架（可前往货盘上架）")
                focusTick++
            } catch (e: Exception) {
                feedback = Feedback(false, e.message ?: "确认收货失败")
            } finally {
                busy = false
            }
        }
    }

    // 启动时尝试恢复已绑定的货盘入库单
    LaunchedEffect(warehouseCode) {
        val saved = store.getBoundPallet(warehouseCode, session.userId)
        if (saved != null && order == null) {
            runCatching { api.inboundDetail(saved.inboundId) }.onSuccess { detail ->
                if (detail.status !in setOf("completed", "confirmed", "cancelled")) {
                    order = detail
                }
            }
        }
    }

    // 监听 PDA 实体扫码广播
    LaunchedEffect(Unit) {
        ScanBus.codes.collect { code ->
            if (order == null) bindOrder(code) else scanSku(code)
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // 顶部栏：‹ 货盘入库   [换单]
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = onBack) { Text("‹ 返回", color = PdaAccent, fontSize = 16.sp) }
            Text("货盘入库", color = PdaInbound, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            if (order != null) {
                TextButton(onClick = ::switchOrder, enabled = !busy) {
                    Text("换单", color = PdaAccent, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                }
            } else {
                Text("", Modifier.width(48.dp))
            }
        }

        if (order == null) {
            // 未绑定入库单：仅保留大输入框
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(PdaSurface, RoundedCornerShape(14.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("绑定货盘入库单", color = PdaText, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                ScanField(
                    value = orderScan,
                    onValueChange = { orderScan = it },
                    onSubmit = { bindOrder(orderScan) },
                    label = "请扫描入库单号",
                    enabled = !busy,
                    autoFocus = true,
                    focusNonce = focusTick,
                )
            }
            FeedbackBar(feedback)
        } else {
            // 已绑定入库单：隐藏单号输入区，从上到下依次为 扫描SKU → 批量录入数量 → 商品名称/SKU → 应收/实收 → 确认收货
            Text("扫描 SKU", color = PdaMuted, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            ScanField(
                value = skuScan,
                onValueChange = { skuScan = it },
                onSubmit = { scanSku(skuScan) },
                label = "请扫描商品条码",
                enabled = !busy,
                autoFocus = true,
                focusNonce = focusTick,
            )

            // 批量录入数量（放在商品名称上方！）
            Text("批量录入数量", color = PdaMuted, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                QtyButton("−", enabled = !busy && parseBatchQty() > 1) {
                    val next = (parseBatchQty() - 1).coerceAtLeast(1)
                    batchQtyText = next.toString()
                }
                OutlinedTextField(
                    value = batchQtyText,
                    onValueChange = { raw ->
                        val digits = raw.filter { it.isDigit() }.take(6)
                        batchQtyText = digits
                    },
                    singleLine = true,
                    enabled = !busy,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    textStyle = androidx.compose.ui.text.TextStyle(
                        color = PdaText,
                        fontSize = 22.sp,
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
                    modifier = Modifier.weight(1f).height(56.dp),
                )
                QtyButton("＋", enabled = !busy) {
                    val next = (parseBatchQty() + 1).coerceAtMost(999999)
                    batchQtyText = next.toString()
                }
            }

            // 商品名称 + 完整 SKU 编码（清晰醒目）
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(PdaSurface, RoundedCornerShape(14.dp))
                    .border(1.dp, PdaSku.copy(alpha = 0.35f), RoundedCornerShape(14.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val item = activeItem
                Text(
                    text = item?.productName?.takeIf { it.isNotBlank() } ?: "请扫描商品 SKU",
                    color = PdaText,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = "SKU：${item?.skuCode ?: "待扫描"}",
                    color = PdaSku,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace,
                )
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(top = 6.dp)
                        .background(PdaSurface2, RoundedCornerShape(10.dp))
                        .padding(vertical = 12.dp),
                    horizontalArrangement = Arrangement.SpaceEvenly,
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("应收", color = PdaMuted, fontSize = 13.sp)
                        Text(
                            text = "${item?.expectedQty ?: order?.itemList?.sumOf { it.expectedQty } ?: 0}",
                            color = PdaText,
                            fontSize = 28.sp,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("实收", color = PdaMuted, fontSize = 13.sp)
                        Text(
                            text = "${item?.actualQty ?: order?.itemList?.sumOf { it.actualQty ?: 0 } ?: 0}",
                            color = PdaOk,
                            fontSize = 28.sp,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
            }

            FeedbackBar(feedback)

            BigButton(
                text = "确认收货",
                color = PdaOk,
                enabled = !busy && (order?.itemList?.sumOf { it.actualQty ?: 0 } ?: 0) > 0,
                onClick = ::confirmReceipt,
            )
        }
    }
}
