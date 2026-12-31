package com.takealot.pda.ui.home

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.takealot.pda.PdaApp
import com.takealot.pda.data.Warehouse
import com.takealot.pda.ui.components.LanguageSwitcher
import com.takealot.pda.scan.ScanBus
import com.takealot.pda.ui.i18n.tr
import com.takealot.pda.ui.theme.PdaAccent
import com.takealot.pda.ui.theme.PdaMuted
import com.takealot.pda.ui.theme.PdaInbound
import com.takealot.pda.ui.theme.PdaErr
import com.takealot.pda.ui.theme.PdaOk
import com.takealot.pda.ui.theme.PdaOutbound
import com.takealot.pda.ui.theme.PdaStocktake
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaSurface2
import com.takealot.pda.ui.theme.PdaText

@Composable
fun HomeScreen(onInbound: (String) -> Unit, onOutbound: (String) -> Unit, onStocktake: () -> Unit, onSettings: () -> Unit, onSync: () -> Unit) {
    val session = PdaApp.instance.session
    val api = PdaApp.instance.api
    var warehouses by remember { mutableStateOf<List<Warehouse>>(emptyList()) }
    var menuOpen by remember { mutableStateOf(false) }
    var warehouseCode by remember { mutableStateOf(session.warehouseCode) }
    val networkOnline = rememberNetworkOnline()
    val scannerReady by ScanBus.receiverActive.collectAsState()
    val scannerHealth by ScanBus.health.collectAsState()
    val scanRecords by PdaApp.instance.workJournal.scanRecords.collectAsState()
    val ecomDrafts by PdaApp.instance.ecomStore.drafts.collectAsState()
    val visibleRecords = scanRecords.filter(PdaApp.instance.workJournal::canSeeRecord)
    val pendingSync = visibleRecords.count { it.state == "pending" } + ecomDrafts.count { it.syncState == "pending" }
    val failedScans = visibleRecords.count { it.state == "failed" } + ecomDrafts.count { it.syncState == "conflict" }
    var warehouseRequest by remember { mutableStateOf(0) }
    var warehouseLoading by remember { mutableStateOf(true) }
    var warehouseError by remember { mutableStateOf(false) }

    // 网络恢复后自动同步电商清点本地待同步草稿
    LaunchedEffect(networkOnline, warehouseCode) {
        if (networkOnline && warehouseCode.isNotBlank() && ecomDrafts.any { it.syncState == "pending" }) {
            PdaApp.instance.ecomStore.syncPendingDrafts(api, warehouseCode, session.userId)
        }
    }

    LaunchedEffect(warehouseRequest) {
        warehouseLoading = true
        warehouseError = false
        try {
            val list = api.warehouses("overseas")
            warehouses = list
            if (warehouseCode.isBlank() && list.isNotEmpty()) {
                session.warehouseCode = list.first().code
                session.warehouseName = list.first().title
                warehouseCode = list.first().code
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            warehouseError = true
        } finally {
            warehouseLoading = false
        }
    }

    val currentWh = warehouses.find { it.code == warehouseCode }
    val whLabel = currentWh?.let { "${it.title} (${it.code})" } ?: warehouseCode.ifBlank { tr("no_warehouse") }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(tr("greeting", session.realName.ifBlank { session.username }), color = PdaText, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
                Text(tr("light_work"), color = PdaMuted, fontSize = 13.sp)
            }
            TextButton(onClick = onSettings) { Text(tr("settings"), color = PdaAccent) }
        }
        LanguageSwitcher()
        Column(
            Modifier.fillMaxWidth().background(PdaSurface, RoundedCornerShape(12.dp)).border(1.dp, PdaMuted.copy(alpha = 0.25f), RoundedCornerShape(12.dp)).padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusItem("仓库", whLabel, warehouseCode.isNotBlank(), Modifier.weight(1f))
                StatusItem("账号", session.username.ifBlank { "—" }, session.username.isNotBlank(), Modifier.weight(1f))
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusItem("网络", if (networkOnline) "已连接" else "已断开", networkOnline, Modifier.weight(1f))
                val scannerText = when {
                    !scannerReady -> "未连接"
                    scannerHealth.lastScanAt == null -> "等待测试扫码"
                    scannerHealth.droppedCount > 0 -> "有 ${scannerHealth.droppedCount} 条未投递"
                    else -> "已收到 ${scannerHealth.lastCode.takeLast(8)}"
                }
                StatusItem("扫码枪", scannerText, scannerReady && scannerHealth.lastScanAt != null && scannerHealth.droppedCount == 0, Modifier.weight(1f))
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusItem("工位", session.workstation.ifBlank { "未设置" }, session.workstation.isNotBlank(), Modifier.weight(1f))
            }
        }
        Column {
            Text(tr("work_warehouse"), color = PdaMuted, fontSize = 12.sp)
            Text(whLabel, color = PdaText, fontSize = 16.sp, modifier = Modifier.fillMaxWidth().background(PdaSurface, RoundedCornerShape(10.dp)).clickable(enabled = warehouses.isNotEmpty()) { menuOpen = true }.padding(14.dp))
            when {
                warehouseLoading -> Text("正在读取仓库列表…", color = PdaMuted, fontSize = 13.sp)
                warehouseError -> TextButton(onClick = { warehouseRequest++ }) {
                    Text("仓库列表读取失败，点击重试", color = PdaErr)
                }
                warehouses.isEmpty() -> TextButton(onClick = { warehouseRequest++ }) {
                    Text("暂无可选海外仓，点击重新读取", color = PdaMuted)
                }
            }
            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                warehouses.forEach { wh ->
                    DropdownMenuItem(text = { Text("${wh.title} (${wh.code})") }, onClick = {
                        session.warehouseCode = wh.code
                        session.warehouseName = wh.title
                        warehouseCode = wh.code
                        menuOpen = false
                    })
                }
            }
        }
        val resume = PdaApp.instance.workJournal.resumeForHome()
        val active = resume.work
        if (pendingSync > 0 || failedScans > 0) {
            WorkTile("待同步与异常记录", "待确认 $pendingSync 条 · 失败 $failedScans 条", PdaErr, true, onClick = onSync)
        }
        if (active == null && PdaApp.instance.workJournal.hasResumeInOtherWarehouse()) {
            Text("其他仓库有未完成作业，请切换到对应仓库继续。", color = PdaMuted, fontSize = 13.sp)
        }
        if (active == null && PdaApp.instance.workJournal.hasUnassignedResume()) {
            Text("历史作业缺少提交账号，请核对 ERP 单据后，从对应作业入口重新绑定。", color = PdaMuted, fontSize = 13.sp)
        }
        if (resume.hasRestrictedWork) {
            Text("部分未完成作业需要相应权限，请联系主管核对。", color = PdaMuted, fontSize = 13.sp)
        }
        if (active != null) {
            val stageKey = when (active.mode) {
                "catalog" -> "catalog_inbound"
                "count" -> "stocktake"
                else -> active.mode
            }
            WorkTile(tr("resume"), "${active.orderNo} · ${tr(stageKey)}", PdaAccent, true) {
                when (active.module) {
                    "inbound" -> onInbound(active.mode)
                    "outbound" -> onOutbound(active.mode)
                    else -> onStocktake()
                }
            }
        }
        Text("${tr("inbound")} · 货盘业务", color = PdaInbound, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp))
        WorkTile(
            tr("pallet_receive"),
            tr("pallet_receive_hint"),
            PdaInbound,
            (session.hasPerm("inbound.arrival_scan") || session.hasPerm("inbound.qc")) && warehouseCode.isNotBlank(),
            warehouseCode.isBlank(),
        ) { onInbound("pallet_receive") }
        WorkTile(
            tr("pallet_putaway"),
            tr("pallet_putaway_hint"),
            PdaInbound,
            session.hasPerm("inbound.putaway") && warehouseCode.isNotBlank(),
            warehouseCode.isBlank(),
        ) { onInbound("pallet_putaway") }

        Text("${tr("inbound")} · 电商业务", color = PdaInbound, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp))
        WorkTile(
            tr("ecom_receive"),
            tr("ecom_receive_hint"),
            PdaInbound,
            (session.hasPerm("inbound.receive") || session.hasPerm("inbound.arrival_scan")) && warehouseCode.isNotBlank(),
            warehouseCode.isBlank(),
        ) { onInbound("ecom_receive") }
        WorkTile(
            tr("ecom_count"),
            tr("ecom_count_hint"),
            PdaInbound,
            session.hasPerm("inbound.qc") && warehouseCode.isNotBlank(),
            warehouseCode.isBlank(),
        ) { onInbound("ecom_count") }
        WorkTile(
            tr("ecom_putaway"),
            tr("ecom_putaway_hint"),
            PdaInbound,
            session.hasPerm("inbound.putaway") && warehouseCode.isNotBlank(),
            warehouseCode.isBlank(),
        ) { onInbound("ecom_putaway") }
        Text("${tr("outbound")} · OUTBOUND", color = PdaOutbound, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp))
        WorkTile(tr("pick"), tr("pick_hint"), PdaOutbound, session.hasPerm("outbound.pick") && warehouseCode.isNotBlank(), warehouseCode.isBlank()) { onOutbound("pick") }
        WorkTile(tr("review"), tr("review_hint"), PdaOutbound, session.hasPerm("outbound.pack") && warehouseCode.isNotBlank(), warehouseCode.isBlank()) { onOutbound("review") }
        WorkTile(tr("ship"), tr("ship_hint"), PdaOutbound, session.hasPerm("outbound.ship") && warehouseCode.isNotBlank(), warehouseCode.isBlank()) { onOutbound("ship") }
        Text("${tr("stocktake")} · STOCKTAKE", color = PdaStocktake, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp))
        WorkTile(tr("stocktake"), tr("stocktake_hint"), PdaStocktake, session.hasPerm("stocktake.count") && warehouseCode.isNotBlank(), warehouseCode.isBlank()) { onStocktake() }
    }
}

@Composable
private fun rememberNetworkOnline(): Boolean {
    val context = LocalContext.current
    val connectivity = remember(context) {
        context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    }
    fun currentStatus(): Boolean {
        val network = connectivity.activeNetwork ?: return false
        val capabilities = connectivity.getNetworkCapabilities(network) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }
    var online by remember(connectivity) { mutableStateOf(currentStatus()) }
    DisposableEffect(connectivity) {
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { online = currentStatus() }
            override fun onLost(network: Network) { online = currentStatus() }
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                online = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            }
        }
        val request = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build()
        runCatching { connectivity.registerNetworkCallback(request, callback) }
        onDispose { runCatching { connectivity.unregisterNetworkCallback(callback) } }
    }
    return online
}

@Composable
private fun StatusItem(label: String, value: String, healthy: Boolean, modifier: Modifier = Modifier) {
    Column(modifier.background(PdaSurface2, RoundedCornerShape(8.dp)).padding(horizontal = 10.dp, vertical = 8.dp)) {
        Text(label, color = PdaMuted, fontSize = 11.sp)
        Text(value, color = if (healthy) PdaOk else PdaErr, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}

@Composable
private fun WorkTile(title: String, subtitle: String, accent: androidx.compose.ui.graphics.Color, enabled: Boolean, needsWarehouse: Boolean = false, onClick: () -> Unit) {
    Column(
        Modifier.fillMaxWidth().height(76.dp).background(if (enabled) PdaSurface else PdaSurface2, RoundedCornerShape(12.dp)).border(1.dp, accent.copy(alpha = if (enabled) 0.3f else 0.1f), RoundedCornerShape(12.dp)).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text(title, color = if (enabled) accent else PdaMuted, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
        Text(if (enabled) subtitle else if (needsWarehouse) tr("select_warehouse") else tr("no_permission"), color = PdaMuted, fontSize = 13.sp)
    }
}
