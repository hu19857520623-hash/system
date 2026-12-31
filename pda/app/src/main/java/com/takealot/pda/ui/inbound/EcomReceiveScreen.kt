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
import com.takealot.pda.data.EcomVoidedBoxInfo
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
 * 电商收货：扫外箱标 → 自动识别 SKU → 自动完成收货 → 自动清空并聚焦，支持跨客户/跨单连续扫描。
 * 若扫到已作废入库单外箱标：识别并显示原 SKU，明确提示已作废禁止收货，并支持一键登记异常到货。
 */
@Composable
fun EcomReceiveScreen(onBack: () -> Unit) {
    val api = PdaApp.instance.api
    val session = PdaApp.instance.session
    val scope = rememberCoroutineScope()

    var boxScan by remember { mutableStateOf("") }
    var currentSku by remember { mutableStateOf("") }
    var voidedBox by remember { mutableStateOf<EcomVoidedBoxInfo?>(null) }
    var voidedReportReqId by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<Feedback?>(null) }
    var focusTick by remember { mutableIntStateOf(0) }

    val warehouseCode = session.warehouseCode

    fun handleScan(rawCode: String) {
        val code = rawCode.trim().uppercase()
        if (code.isBlank() || busy) return
        if (warehouseCode.isBlank()) {
            feedback = Feedback(false, "请先在首页选择作业仓库")
            boxScan = ""
            focusTick++
            return
        }
        // 切换箱子时先清除上一条 SKU 与作废态，避免误认
        currentSku = ""
        voidedBox = null
        voidedReportReqId = null
        boxScan = ""
        scope.launch {
            busy = true
            feedback = Feedback(true, "正在收货 $code…", processing = true)
            try {
                val res = api.ecomReceiveBox(
                    boxCode = code,
                    warehouseCode = warehouseCode,
                    clientRequestId = UUID.randomUUID().toString(),
                )
                currentSku = res.sku
                feedback = Feedback(true, "✓ 收货成功")
            } catch (e: Exception) {
                val voidInfo = e.asVoidedBoxInfo()
                if (voidInfo != null) {
                    boxScan = voidInfo.boxCode.ifBlank { code }
                    currentSku = voidInfo.sku
                    voidedBox = voidInfo.copy(boxCode = voidInfo.boxCode.ifBlank { code })
                    voidedReportReqId = UUID.randomUUID().toString()
                    feedback = Feedback(false, "✕ 该入库单已作废，请联系仓库主管处理")
                } else {
                    currentSku = ""
                    feedback = Feedback(false, e.message ?: "外箱收货失败")
                }
            } finally {
                busy = false
                focusTick++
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
                focusTick++
            }
        }
    }

    LaunchedEffect(Unit) {
        ScanBus.codes.collect { code -> handleScan(code) }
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
            Text("电商收货", color = PdaInbound, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            Text("", Modifier.width(48.dp))
        }

        // 外箱标扫描框
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = "请扫描外箱标",
                color = PdaText,
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
            )
            ScanField(
                value = boxScan,
                onValueChange = { boxScan = it },
                onSubmit = { handleScan(boxScan) },
                label = "扫描或输入外箱标",
                enabled = !busy,
                autoFocus = true,
                focusNonce = focusTick,
            )
        }

        // 只读 SKU 编码栏
        Column(
            Modifier
                .fillMaxWidth()
                .background(PdaSurface, RoundedCornerShape(14.dp))
                .border(1.dp, PdaSku.copy(alpha = 0.35f), RoundedCornerShape(14.dp))
                .padding(horizontal = 18.dp, vertical = 18.dp),
        ) {
            Text("SKU 编码（自动识别 · 只读）", color = PdaMuted, fontSize = 13.sp)
            Text(
                text = "SKU：${currentSku.ifBlank { "待扫描" }}",
                color = if (currentSku.isNotBlank()) PdaSku else PdaMuted,
                fontSize = 26.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                modifier = Modifier.padding(top = 6.dp),
            )
        }

        // 扫到已作废外箱标时：明确红字提示 + 登记异常到货按钮（绝不自动恢复或入库）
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
                Text(
                    text = "✕ 该入库单已作废",
                    color = PdaErr,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = "请联系仓库主管处理（原单：${info.inboundNo}）",
                    color = PdaErr,
                    fontSize = 15.sp,
                    textAlign = TextAlign.Center,
                )
                BigButton(
                    text = if (busy) "正在登记…" else "登记异常到货",
                    enabled = !busy,
                    color = PdaErr,
                    onClick = { reportVoidedArrival() },
                )
            }
        }

        if (voidedBox == null) {
            FeedbackBar(feedback)
        }
    }
}
