package com.takealot.pda.data

import com.google.gson.Gson
import com.google.gson.JsonElement
import com.google.gson.JsonParser
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asContextElement
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit
import java.util.UUID
import com.takealot.pda.BuildConfig
import com.takealot.pda.scan.ScanDiagnostics

class ErpClient(
    private val session: SessionStore,
    private val journal: PdaWorkJournal? = null,
    private val isNetworkOnline: () -> Boolean = { true },
) {
    private val gson = Gson()
    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private val requestGuard = InFlightRequestGuard()
    private val http = OkHttpClient.Builder()
        .connectionPool(ConnectionPool(8, 5, TimeUnit.MINUTES))
        .pingInterval(25, TimeUnit.SECONDS)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .writeTimeout(45, TimeUnit.SECONDS)
        .callTimeout(50, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build()

    suspend fun login(username: String, password: String): AuthUser = withContext(Dispatchers.IO) {
        val scope = session.requestScope()
        val data = withContext(replayScope.asContextElement(scope)) {
            postJson("/auth/login", mapOf("username" to username, "password" to password), auth = false)
        }
        val token = data.asJsonObject.get("token")?.asString.orEmpty()
        val user = gson.fromJson(data.asJsonObject.get("user"), AuthUser::class.java)
            ?: throw ErpException("登录响应缺少用户信息")
        if (token.isBlank()) throw ErpException("登录响应缺少 token")
        if (!user.canUsePda()) throw ErpException("该职位不能登录仓储 PDA，请使用仓库账号")
        if (!session.saveLogin(scope, token, user)) throw ErpException("登录环境已变更，请重新登录")
        user
    }

    suspend fun warehouses(type: String = "overseas"): List<Warehouse> = withContext(Dispatchers.IO) {
        parseWarehouseList(get("/warehouses?type=$type"), gson)
    }

    suspend fun inboundList(keyword: String? = null, status: String? = null, pageSize: Int = 20, warehouseCode: String? = null, page: Int = 1): PageResult<InboundOrder> =
        withContext(Dispatchers.IO) {
            val q = buildString {
                append("/inbound?page=$page&pageSize=$pageSize")
                if (!keyword.isNullOrBlank()) append("&keyword=${keyword.encodeUrl()}")
                if (!status.isNullOrBlank()) append("&status=$status")
                if (!warehouseCode.isNullOrBlank()) append("&warehouseCode=${warehouseCode.encodeUrl()}")
            }
            parseOperationalInboundPage(get(q), gson)
        }

    suspend fun lookupInboundId(code: String, warehouse: String): Int = withContext(Dispatchers.IO) {
        val result = get("/inbound/scan-lookup?scanCode=${code.encodeUrl()}&warehouseCode=${warehouse.encodeUrl()}")
        val id = result.takeIf { it.isJsonObject }?.asJsonObject?.get("id")
            ?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asString?.toIntOrNull()
        id?.takeIf { it > 0 } ?: throw ErpException("无法核对入库单，请重新扫描")
    }

    suspend fun inboundDetail(id: Int): InboundOrder = withContext(Dispatchers.IO) {
        gson.fromJson(get("/inbound/$id?reconcileCatalog=false"), InboundOrder::class.java)
    }

    suspend fun arrivalScan(
        scanCode: String,
        warehouseCode: String,
        clientRequestId: String = UUID.randomUUID().toString(),
    ): ArrivalScanResult = withContext(Dispatchers.IO) {
        val receipt = gson.fromJson(
            postJson(
                "/inbound/arrival-scan",
                mapOf("scanCode" to scanCode, "warehouseCode" to warehouseCode, "clientRequestId" to clientRequestId),
            ),
            ArrivalScanResult::class.java,
        )
        if (receipt?.order?.let { it.id > 0 && it.no.isNotBlank() && it.warehouseCode == warehouseCode } != true) {
            throw ErpException("到仓回执缺少原单信息，请到「待同步记录」核对", retriable = true)
        }
        receipt
    }

    suspend fun bindCatalogInbound(
        scanCode: String,
        warehouseCode: String,
        clientRequestId: String = UUID.randomUUID().toString(),
    ): InboundOrder = withContext(Dispatchers.IO) {
        val result = postJson(
            "/inbound/catalog-bind",
            mapOf("scanCode" to scanCode, "warehouseCode" to warehouseCode, "clientRequestId" to clientRequestId),
        )
        catalogBindingReceipt(result, scanCode, warehouseCode, gson)
    }

    internal fun catalogBindingReceipt(result: JsonElement, record: PdaScanRecord): InboundOrder {
        val warehouseCode = record.catalogBindingWarehouse
            ?: throw ErpException("原货盘绑定请求缺少仓库，请由主管核对原记录", retriable = true)
        return catalogBindingReceipt(result, record.scanCode, warehouseCode, gson)
    }

    suspend fun receiveBox(id: Int, scanCode: String, clientRequestId: String, orderNo: String?, expectedBox: String?): ScanActionResult =
        withContext(Dispatchers.IO) {
            postJson("/inbound/$id/receive-box", mapOf("scanCode" to scanCode, "clientRequestId" to clientRequestId))
                .requireInboundSyncAcknowledged().requireBoxScanReceipt(id, orderNo, expectedBox, gson)
        }

    suspend fun recordReceivedCartonCount(order: InboundOrder, receivedCartonCount: Int, differenceReason: String, clientRequestId: String) =
        withContext(Dispatchers.IO) {
            postJson("/inbound/${order.id}/received-carton-count", mapOf(
                "receivedCartonCount" to receivedCartonCount,
                "differenceReason" to differenceReason.trim(),
                "clientRequestId" to clientRequestId,
            )).requireInboundSyncAcknowledged().requireCartonCountReceipt(order.id, order.no, receivedCartonCount)
        }

    suspend fun reportInboundException(id: Int, exceptionType: String, scanCode: String = "", remark: String = "", clientRequestId: String = UUID.randomUUID().toString()): ScanActionResult = withContext(Dispatchers.IO) {
        gson.fromJson(
            postJson("/inbound/$id/report-exception", mapOf(
                "exceptionType" to exceptionType,
                "scanCode" to scanCode.trim(),
                "remark" to remark.trim(),
                "clientRequestId" to clientRequestId,
            )).requireInboundSyncAcknowledged().requireExceptionReportReceipt(),
            ScanActionResult::class.java,
        )
    }

    suspend fun scanQc(
        id: Int,
        scanCode: String,
        increment: Int = 1,
        clientRequestId: String? = null,
        lengthCm: Double? = null,
        widthCm: Double? = null,
        heightCm: Double? = null,
        weightKg: Double? = null,
        catalogCount: Boolean = false,
        orderNo: String? = null,
        expectedSku: String? = null,
    ): ScanActionResult = withContext(Dispatchers.IO) {
        val body = mutableMapOf<String, Any?>(
            "scanCode" to scanCode,
            "increment" to increment,
            "clientRequestId" to clientRequestId,
        )
        if (catalogCount) body["catalogCount"] = true
        if (lengthCm != null && lengthCm > 0) body["lengthCm"] = lengthCm
        if (widthCm != null && widthCm > 0) body["widthCm"] = widthCm
        if (heightCm != null && heightCm > 0) body["heightCm"] = heightCm
        if (weightKg != null && weightKg > 0) body["weightKg"] = weightKg
        postJson("/inbound/$id/scan-qc", body).requireInboundSyncAcknowledged()
            .requireQcScanReceipt(id, orderNo, increment, expectedSku, gson)
    }

    suspend fun submitQc(id: Int, body: Map<String, Any?>, clientRequestId: String) = withContext(Dispatchers.IO) {
        postJson("/inbound/$id/qc", body + ("clientRequestId" to clientRequestId))
            .requireInboundSyncAcknowledged().requireQcSubmitReceipt(id, gson)
    }

    suspend fun reduceInbound(order: InboundOrder, kind: String, body: Map<String, Any?>, sku: String?) =
        withContext(Dispatchers.IO) {
            require(kind in setOf("qc", "carton", "putaway"))
            val request = gson.toJsonTree(body)
            postJson("/inbound/${order.id}/reduce-$kind", request).requireInboundSyncAcknowledged()
                .verifyReductionReceipt(order.id, order.no, kind, request, sku)
        }

    suspend fun measureDimensions(id: Int, body: Map<String, Any?>, clientRequestId: String) = withContext(Dispatchers.IO) {
        postJson("/inbound/$id/measure-dimensions", body + ("clientRequestId" to clientRequestId)).requireInboundSyncAcknowledged()
    }

    suspend fun putaway(order: InboundOrder, body: Map<String, Any?>, clientRequestId: String): InboundOrder =
        withContext(Dispatchers.IO) {
            val payload = gson.toJsonTree(body + ("clientRequestId" to clientRequestId))
            val expected = payload.readPutawayRequest(order.id, order.no, order.warehouseCode)
            val selectedSkus = order.itemList.filter { it.id in expected.itemQuantities }.associate { it.id to it.skuCode }
            val result = postJson("/inbound/${order.id}/putaway", payload).requireInboundSyncAcknowledged()
            expected.copy(expectedSkus = selectedSkus).verifyReceipt(result, gson)
        }

    suspend fun resolveException(order: InboundOrder, body: Map<String, Any?>, clientRequestId: String) =
        withContext(Dispatchers.IO) {
            postJson("/inbound/${order.id}/resolve-exception", body + ("clientRequestId" to clientRequestId))
                .requireInboundSyncAcknowledged().requireExceptionReleaseReceipt(order.id, order.no)
        }

    // ───────────── 电商按外箱独立作业接口 ─────────────

    suspend fun ecomReceiveBox(
        boxCode: String,
        warehouseCode: String,
        clientRequestId: String = UUID.randomUUID().toString(),
    ): EcomReceiveBoxResult = withContext(Dispatchers.IO) {
        val el = postJson(
            "/inbound/ecom/boxes/receive",
            mapOf(
                "boxCode" to boxCode.trim().uppercase(),
                "warehouseCode" to warehouseCode.trim(),
                "clientRequestId" to clientRequestId,
            ),
        )
        gson.fromJson(el, EcomReceiveBoxResult::class.java)
    }

    suspend fun ecomScanCount(
        boxCode: String,
        warehouseCode: String,
        deviceId: String,
        takeover: Boolean = false,
    ): EcomScanCountResult = withContext(Dispatchers.IO) {
        val el = postJson(
            "/inbound/ecom/boxes/scan-count",
            mapOf(
                "boxCode" to boxCode.trim().uppercase(),
                "warehouseCode" to warehouseCode.trim(),
                "deviceId" to deviceId,
                "takeover" to takeover,
            ),
        )
        gson.fromJson(el, EcomScanCountResult::class.java)
    }

    suspend fun ecomSaveCountDraft(
        boxCode: String,
        warehouseCode: String,
        countedQty: Int?,
        lengthCm: Double?,
        widthCm: Double?,
        heightCm: Double?,
        remeasure: Boolean,
        currentStep: String,
        deviceId: String,
        expectedCartonVersion: Int?,
        expectedDraftVersion: Int?,
    ): EcomSaveDraftResult = withContext(Dispatchers.IO) {
        val body = linkedMapOf<String, Any?>(
            "warehouseCode" to warehouseCode.trim(),
            "remeasure" to remeasure,
            "currentStep" to currentStep,
            "deviceId" to deviceId,
        )
        if (countedQty != null) body["countedQty"] = countedQty
        if (lengthCm != null && lengthCm > 0) body["lengthCm"] = lengthCm
        if (widthCm != null && widthCm > 0) body["widthCm"] = widthCm
        if (heightCm != null && heightCm > 0) body["heightCm"] = heightCm
        if (expectedCartonVersion != null) body["expectedCartonVersion"] = expectedCartonVersion
        if (expectedDraftVersion != null) body["expectedDraftVersion"] = expectedDraftVersion
        val el = postJson("/inbound/ecom/boxes/${boxCode.trim().uppercase().encodeUrl()}/count-draft", body)
        gson.fromJson(el, EcomSaveDraftResult::class.java)
    }

    suspend fun ecomConfirmCount(
        boxCode: String,
        warehouseCode: String,
        actualQty: Int,
        lengthCm: Double?,
        widthCm: Double?,
        heightCm: Double?,
        remeasure: Boolean,
        expectedVersion: Int?,
        deviceId: String,
        clientRequestId: String = UUID.randomUUID().toString(),
    ): EcomConfirmCountResult = withContext(Dispatchers.IO) {
        val body = linkedMapOf<String, Any?>(
            "warehouseCode" to warehouseCode.trim(),
            "actualQty" to actualQty,
            "remeasure" to remeasure,
            "deviceId" to deviceId,
            "clientRequestId" to clientRequestId,
        )
        if (lengthCm != null && lengthCm > 0) body["lengthCm"] = lengthCm
        if (widthCm != null && widthCm > 0) body["widthCm"] = widthCm
        if (heightCm != null && heightCm > 0) body["heightCm"] = heightCm
        if (expectedVersion != null) body["expectedVersion"] = expectedVersion
        val el = postJson("/inbound/ecom/boxes/${boxCode.trim().uppercase().encodeUrl()}/confirm-count", body)
        gson.fromJson(el, EcomConfirmCountResult::class.java)
    }

    suspend fun ecomScanPutaway(
        boxCode: String,
        warehouseCode: String,
    ): EcomScanPutawayResult = withContext(Dispatchers.IO) {
        val el = postJson(
            "/inbound/ecom/boxes/scan-putaway",
            mapOf(
                "boxCode" to boxCode.trim().uppercase(),
                "warehouseCode" to warehouseCode.trim(),
            ),
        )
        gson.fromJson(el, EcomScanPutawayResult::class.java)
    }

    suspend fun ecomPutawayBox(
        boxCode: String,
        locationCode: String,
        warehouseCode: String,
        expectedVersion: Int?,
        clientRequestId: String = UUID.randomUUID().toString(),
    ): EcomPutawayBoxResult = withContext(Dispatchers.IO) {
        val body = linkedMapOf<String, Any?>(
            "boxCode" to boxCode.trim().uppercase(),
            "locationCode" to locationCode.trim().uppercase(),
            "warehouseCode" to warehouseCode.trim(),
            "clientRequestId" to clientRequestId,
        )
        if (expectedVersion != null) body["expectedVersion"] = expectedVersion
        val el = postJson("/inbound/ecom/boxes/putaway", body)
        gson.fromJson(el, EcomPutawayBoxResult::class.java)
    }

    suspend fun ecomGetBoxStatus(boxCode: String): EcomBoxStatusResult = withContext(Dispatchers.IO) {
        val el = get("/inbound/ecom/boxes/${boxCode.trim().uppercase().encodeUrl()}/status")
        gson.fromJson(el, EcomBoxStatusResult::class.java)
    }

    suspend fun ecomReportBoxException(
        boxCode: String,
        warehouseCode: String,
        exceptionType: String,
        description: String,
        clientRequestId: String = UUID.randomUUID().toString(),
    ): EcomReportExceptionResult = withContext(Dispatchers.IO) {
        val el = postJson(
            "/inbound/ecom/boxes/${boxCode.trim().uppercase().encodeUrl()}/exception",
            mapOf(
                "warehouseCode" to warehouseCode.trim(),
                "exceptionType" to exceptionType,
                "description" to description.trim(),
                "clientRequestId" to clientRequestId,
            ),
        )
        gson.fromJson(el, EcomReportExceptionResult::class.java)
    }

    suspend fun ecomReportVoidedArrival(
        boxCode: String,
        warehouseCode: String,
        description: String = "已作废入库单外箱异常到货，请联系仓库主管处理",
        clientRequestId: String = UUID.randomUUID().toString(),
    ): EcomReportExceptionResult = ecomReportBoxException(
        boxCode = boxCode,
        warehouseCode = warehouseCode,
        exceptionType = "voided_arrival",
        description = description,
        clientRequestId = clientRequestId,
    )

    suspend fun outboundList(
        keyword: String? = null, status: String? = null, pickerId: Int? = null,
        warehouseCode: String? = null, pageSize: Int = 50, page: Int = 1,
    ): PageResult<OutboundOrder> = withContext(Dispatchers.IO) {
        val q = buildString {
            append("/outbound?page=$page&pageSize=$pageSize")
            if (!keyword.isNullOrBlank()) append("&keyword=${keyword.encodeUrl()}")
            if (!status.isNullOrBlank()) append("&status=$status")
            if (pickerId != null && pickerId > 0) append("&pickerId=$pickerId")
            if (!warehouseCode.isNullOrBlank()) append("&warehouseCode=$warehouseCode")
        }
        parseOutboundPage(get(q), gson)
    }

    suspend fun outboundDetail(id: Int): OutboundOrder = withContext(Dispatchers.IO) {
        gson.fromJson(get("/outbound/$id"), OutboundOrder::class.java)
    }

    suspend fun claimPick(id: Int): OutboundOrder = withContext(Dispatchers.IO) {
        gson.fromJson(postJson("/outbound/$id/claim-pick", emptyMap<String, Any?>()), OutboundOrder::class.java)
    }

    suspend fun pickSuggestions(id: Int): PickSuggestions = withContext(Dispatchers.IO) {
        gson.fromJson(get("/outbound/$id/pick-suggestions"), PickSuggestions::class.java)
    }

    suspend fun pick(id: Int, items: List<Map<String, Any?>>, clientRequestId: String = UUID.randomUUID().toString()) = withContext(Dispatchers.IO) {
        postJson("/outbound/$id/pick", mapOf("pickSource" to "pda", "items" to items, "clientRequestId" to clientRequestId))
            .requireOutboundStageReceipt(id, OutboundReceiptStage.PICK)
    }

    suspend fun startReview(id: Int, clientRequestId: String = UUID.randomUUID().toString()): OutboundOrder = withContext(Dispatchers.IO) {
        gson.fromJson(postJson("/outbound/$id/start-review", mapOf("clientRequestId" to clientRequestId)), OutboundOrder::class.java)
    }

    suspend fun pack(id: Int, cartons: List<Map<String, Double>> = emptyList(), clientRequestId: String = UUID.randomUUID().toString()) = withContext(Dispatchers.IO) {
        postJson(
            "/outbound/$id/pack",
            mapOf("reviewSource" to "pda", "cartons" to cartons, "clientRequestId" to clientRequestId),
        ).requireOutboundStageReceipt(id, OutboundReceiptStage.PACK)
    }

    suspend fun reportPickException(
        id: Int,
        itemId: Int,
        locationCode: String,
        pickedQty: Int,
        problemType: String,
        remark: String,
        clientRequestId: String = UUID.randomUUID().toString(),
    ) = withContext(Dispatchers.IO) {
        postJson("/outbound/$id/pick-exception", mapOf(
            "itemId" to itemId,
            "locationCode" to locationCode,
            "pickedQty" to pickedQty,
            "problemType" to problemType,
            "remark" to remark,
            "clientRequestId" to clientRequestId,
        )).asJsonObject
    }

    suspend fun setOutboundProblem(id: Int, problemType: String, remark: String, clientRequestId: String = UUID.randomUUID().toString()): OutboundOrder = withContext(Dispatchers.IO) {
        gson.fromJson(
            postJson("/outbound/$id/problem", mapOf(
                "markType" to "problem",
                "problemType" to problemType,
                "problemRemark" to remark.trim(),
                "clientRequestId" to clientRequestId,
            )).requireOutboundProblemReceipt(id, problemType),
            OutboundOrder::class.java,
        )
    }

    suspend fun ship(order: OutboundOrder, body: Map<String, Any?>, clientRequestId: String) = withContext(Dispatchers.IO) {
        val payload = gson.toJsonTree(body + ("clientRequestId" to clientRequestId))
        val request = payload.readShipmentRequest(order.id, order.no, order.warehouseCode)
        postJson("/outbound/${order.id}/ship", payload).requireShipSyncAcknowledged(request)
    }

    suspend fun stocktakes(warehouseCode: String? = null, status: String? = null, stocktakeNo: String? = null): List<StocktakePlan> =
        withContext(Dispatchers.IO) {
            val q = buildString {
                append("/management-loop/stocktakes?")
                if (!warehouseCode.isNullOrBlank()) append("warehouseCode=$warehouseCode&")
                if (!status.isNullOrBlank()) append("status=$status&")
                if (!stocktakeNo.isNullOrBlank()) append("stocktakeNo=${stocktakeNo.encodeUrl()}&")
            }.trimEnd('&', '?')
            parseStocktakeList(get(q), gson)
        }

    suspend fun stocktake(id: Int): StocktakePlan = withContext(Dispatchers.IO) {
        gson.fromJson(get("/management-loop/stocktakes/$id"), StocktakePlan::class.java)
    }

    suspend fun stocktakeCount(plan: StocktakePlan, sku: String, body: Map<String, Any?>, clientRequestId: String): StocktakePlan =
        withContext(Dispatchers.IO) {
            val payload = gson.toJsonTree(body + ("clientRequestId" to clientRequestId))
            val request = payload.readStocktakeCountRequest()
            val result = postJson("/management-loop/stocktakes/${plan.id}/count", payload)
            val refreshed = runCatching { gson.fromJson(result, StocktakePlan::class.java) }.getOrNull()
            requireStocktakeCountReceipt(refreshed, plan.id, plan.no, request, session.userId, sku, plan.warehouseCode)
        }

    internal fun stocktakeCountReceipt(result: JsonElement, record: PdaScanRecord, orderId: Int): StocktakePlan {
        val request = JsonParser.parseString(record.retryBodyJson.orEmpty()).readStocktakeCountRequest()
        val plan = runCatching { gson.fromJson(result, StocktakePlan::class.java) }.getOrNull()
        return requireStocktakeCountReceipt(plan, orderId, record.orderNo, request, session.userId, record.scanCode)
    }

    private val replayScope = ThreadLocal<AuthRequestScope>()

    suspend fun <T> submitPrepared(recordId: String, action: suspend () -> T): T {
        val record = journal?.pendingRecord(recordId)
            ?: throw ErpException("未找到原作业请求，请返回单据核对后重试", retriable = true)
        return replayAsOriginalOwner(record) {
            withSavedRequestAuthRecovery(action)
        }
    }

    suspend fun <T> replayAsOriginalOwner(record: PdaScanRecord, action: suspend () -> T): T {
        val scope = session.requestScope()
        if (record.ownerId != scope.userId || record.serverUrl != scope.baseUrl || scope.token.isBlank()) {
            throw ErpException("请使用原账号和原服务器核对待同步请求", retriable = true)
        }
        return withContext(replayScope.asContextElement(scope)) {
            val result = action()
            requireCurrentScope(scope)
            result
        }
    }

    suspend fun retryPending(record: PdaScanRecord) = withContext(Dispatchers.IO) {
        val endpoint = record.retryEndpoint.orEmpty()
        val payload = record.originalPostPayload()
            ?: throw ErpException("待同步记录与原请求不一致，请由主管核对原单和操作流水", retriable = true)
        val putaway = if (endpoint.startsWith("/inbound/") && endpoint.endsWith("/putaway")) {
            val id = record.orderId
            if (id == null || endpoint != "/inbound/$id/putaway") {
                throw ErpException("待同步记录与原上架单不一致，请由主管核对", retriable = true)
            }
            val identity = record.putawayIdentity
            payload.readPutawayRequest(id, record.orderNo, identity?.warehouse)
                .copy(expectedSkus = identity?.skus.orEmpty())
        } else null
        val cartonOrderId = record.orderId
        val cartonCount = if (endpoint.startsWith("/inbound/") && endpoint.endsWith("/received-carton-count")) {
            val count = payload.takeIf { it.isJsonObject }?.asJsonObject?.get("receivedCartonCount")
                ?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asString?.toIntOrNull()
            if (cartonOrderId == null || endpoint != "/inbound/$cartonOrderId/received-carton-count" || count == null || count <= 0) {
                throw ErpException("待同步记录缺少原收货单或实收箱数，请由主管核对", retriable = true)
            }
            count
        } else null
        val shipment = if (endpoint.startsWith("/outbound/") && endpoint.endsWith("/ship")) {
            val id = record.orderId
            if (id == null || endpoint != "/outbound/$id/ship") {
                throw ErpException("待同步记录与原发运单不一致，请由主管核对", retriable = true)
            }
            payload.readShipmentRequest(id, record.orderNo)
        } else null
        if (endpoint.startsWith("/management-loop/stocktakes/") && endpoint.endsWith("/count")) {
            if (record.orderId == null || endpoint != "/management-loop/stocktakes/${record.orderId}/count") {
                throw ErpException("待同步记录与原盘点单不一致，请由主管核对", retriable = true)
            }
            payload.readStocktakeCountRequest()
        }
        val reduction = endpoint.substringAfterLast('/').removePrefix("reduce-").takeIf {
            record.module == "inbound" && endpoint.substringAfterLast('/') == "reduce-$it" && it in setOf("carton", "qc", "putaway")
        }
        if (reduction != null && (record.orderId == null || endpoint != "/inbound/${record.orderId}/reduce-$reduction")) {
            throw ErpException("待同步记录与原减少数量单据不一致，请由主管核对", retriable = true)
        }
        val release = endpoint.startsWith("/inbound/") && endpoint.endsWith("/resolve-exception")
        val releaseId = if (release) record.orderId?.takeIf { endpoint == "/inbound/$it/resolve-exception" }
            ?: throw ErpException("待同步记录与原异常放行单不一致，请由主管核对", retriable = true)
            else null
        val result = postJson(endpoint, payload)
        if (endpoint.startsWith("/outbound/")) {
            when (endpoint.substringAfterLast('/')) {
                "pick" -> result.requireOutboundStageReceipt(record.orderId, OutboundReceiptStage.PICK)
                "pack" -> result.requireOutboundStageReceipt(record.orderId, OutboundReceiptStage.PACK)
                "problem" -> result.requireOutboundProblemReceipt(record.orderId, record.mode.removePrefix("problem_"))
            }
        }
        shipment?.let { result.requireShipSyncAcknowledged(it) }
        if (endpoint.startsWith("/inbound/")) result.requireInboundSyncAcknowledged()
        putaway?.verifyReceipt(result, gson)
        if (releaseId != null) result.requireExceptionReleaseReceipt(releaseId, record.orderNo)
        if (reduction != null && record.orderId != null) {
            result.verifyReductionReceipt(record.orderId, record.orderNo, reduction, payload, record.retrySku)
        }
        if (cartonCount != null && cartonOrderId != null) {
            result.requireCartonCountReceipt(cartonOrderId, record.orderNo, cartonCount)
        }
        if (record.mode == "measure" && endpoint == "/inbound/${record.orderId}/scan-qc" && record.orderId != null) {
            result.requireQcScanReceipt(record.orderId, record.orderNo, 0, record.scanCode, gson)
        }
        if (endpoint.startsWith("/inbound/") && endpoint.endsWith("/qc")) result.requireQcSubmitReceipt(record.orderId, gson)
        if (endpoint.startsWith("/inbound/") && endpoint.endsWith("/report-exception")) result.requireExceptionReportReceipt()
        result
    }

    private fun get(path: String): JsonElement = execute(request(path).get().build(), requireAuth = true, clientRequestId = null)

    private fun postJson(path: String, body: Any, auth: Boolean = true): JsonElement {
        val clientRequestId = extractClientRequestId(body)
        val payload = gson.toJson(body).toRequestBody(jsonType)
        val builder = request(path, auth)
        if (clientRequestId != null) {
            builder.header("X-Client-Request-Id", clientRequestId)
        }
        return execute(builder.post(payload).build(), requireAuth = auth, clientRequestId = clientRequestId)
    }

    private fun requireCurrentScope(scope: AuthRequestScope) {
        if (scope != session.requestScope()) {
            throw ErpException("登录或服务器已切换，原请求已保留，请使用原账号继续", retriable = true)
        }
    }

    private fun request(path: String, auth: Boolean = true): Request.Builder {
        val scope = replayScope.get()?.also(::requireCurrentScope) ?: session.requestScope()
        val baseUrl = scope.baseUrl
        if (!BuildConfig.DEBUG && baseUrl.startsWith("http://", ignoreCase = true)) {
            throw ErpException("正式环境禁止明文 HTTP 连接，请使用 HTTPS 服务器地址", retriable = false)
        }
        val builder = Request.Builder().url("$baseUrl$path")
        val token = scope.token
        if (auth) builder.tag(AuthRequestScope::class.java, scope)
        if (auth) {
            if (token.isBlank() || SessionStore.isJwtExpired(token)) {
                session.invalidateAuth(scope)
                throw ErpException("登录已过期，请重新登录", 401)
            }
            builder.header("Authorization", "Bearer $token")
        }
        builder.header("Accept", "application/json")
        return builder
    }

    private fun execute(request: Request, requireAuth: Boolean, clientRequestId: String?): JsonElement {
        val journalStarted = System.nanoTime()
        if (request.method != "GET" && requireAuth && clientRequestId != null) journal?.flushBeforeRequest()
        val scope = request.tag(AuthRequestScope::class.java) ?: replayScope.get()
        scope?.let(::requireCurrentScope)
        if (!isNetworkOnline()) {
            throw ErpException("当前设备已离线，作业已保存在本地「待同步记录」，恢复网络后可安全重试", retriable = true)
        }
        requestGuard.acquire(clientRequestId)
        val journalMs = ScanDiagnostics.millis(System.nanoTime() - journalStarted)
        val requestStarted = System.nanoTime()
        val isIdempotent = request.method == "GET" || clientRequestId != null
        try {
            val result = executeWithSafeRetry(isIdempotent = isIdempotent) {
                scope?.let(::requireCurrentScope)
                executeResponse(request, scope)
            }
            requestGuard.markConfirmed(clientRequestId)
            return result
        } finally {
            requestGuard.release(clientRequestId)
            ScanDiagnostics.recordRequest(request.url.encodedPath, journalMs, ScanDiagnostics.millis(System.nanoTime() - requestStarted))
        }
    }

    private fun executeResponse(request: Request, scope: AuthRequestScope?): JsonElement {
        val resp = try {
            http.newCall(request).execute()
        } catch (e: SocketTimeoutException) {
            throw ErpException("连接 ERP 超时，请稍后重试；已提交操作请先核对待同步记录", retriable = true)
        } catch (e: IOException) {
            throw ErpException("无法连接 ERP，请检查网络后重试；已提交操作请先核对待同步记录", retriable = true)
        }
        resp.use {
            try {
                val body = it.body?.string().orEmpty()
                scope?.let(::requireCurrentScope)
                return parseErpResponse(body, it.code)
            } catch (e: ErpException) {
                if (e.code == 401) {
                    request.tag(AuthRequestScope::class.java)?.let(session::invalidateAuth)
                }
                throw e
            } catch (_: IOException) {
                throw ErpException("读取 ERP 响应中断，请核对待同步记录后重试", retriable = true)
            }
        }
    }

    private fun friendly401(message: String): String {
        val text = message.trim()
        if (text.contains("过期") || text.contains("失效") || text.contains("重新登录") || text.contains("密码")) return text
        return "登录已过期，请重新登录"
    }

    private fun String.encodeUrl() = java.net.URLEncoder.encode(this, "UTF-8")
}

private fun JsonElement.requireInboundSyncAcknowledged(): JsonElement {
    if (isJsonObject && listOf("syncPending", "feePending").any { key ->
            val value = asJsonObject.get(key)
            value?.isJsonPrimitive == true && value.asJsonPrimitive.isBoolean && value.asBoolean
        }) {
        throw ErpException("仓库作业已保存，同步待确认。请在「待同步记录」核对原请求", retriable = true)
    }
    return this
}

internal fun catalogBindingReceipt(result: JsonElement, scanCode: String, warehouseCode: String, gson: Gson): InboundOrder {
    val order = runCatching { gson.fromJson(result, InboundOrder::class.java) }.getOrNull()
    if (order == null || order.id <= 0 || !order.no.equals(scanCode.trim(), ignoreCase = true) ||
        order.warehouseCode != warehouseCode) {
        throw ErpException("货盘绑定回执与原单不匹配，请到「待同步记录」核对", retriable = true)
    }
    return order
}
