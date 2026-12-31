package com.takealot.pda.data

import com.google.gson.JsonElement
import com.google.gson.JsonParser

/** Keep gateway pages and framework errors out of warehouse operator feedback. */
fun erpFailureMessage(raw: String?, code: Int): String {
    val message = raw.orEmpty().trim()
    return when {
        code == 401 -> if (message.any { it in '\u4e00'..'\u9fff' }) message else "登录已过期，请使用原账号重新登录，再到「待同步记录」重试原请求，不要重新扫描"
        code == 403 -> if (message.any { it in '\u4e00'..'\u9fff' }) message else "当前账号没有操作权限，原操作已保留。权限恢复后，请到「待同步记录」重试原请求，不要重新扫描"
        code == 429 -> if (message.any { it in '\u4e00'..'\u9fff' }) message else "操作过于频繁，原操作已保留。请稍后到「待同步记录」重试原请求，不要重新扫描"
        code >= 500 -> "ERP 服务暂时不可用，请稍后重试；已提交操作请先核对待同步记录"
        message.contains('<') || message.contains('>') -> "服务器响应异常，请稍后重试或联系主管"
        message.any { it in '\u4e00'..'\u9fff' } -> message
        code == 404 -> "未找到对应单据或功能，请核对后重试"
        code == 409 -> "单据状态已变化，请刷新后核对再继续"
        code == 400 || code == 422 -> "提交内容未通过校验，请核对单号、数量及当前作业状态"
        else -> "请求失败，请稍后重试或联系主管（错误码 $code）"
    }
}

fun parseErpResponse(text: String, httpCode: Int): JsonElement {
    val root = runCatching { JsonParser.parseString(text).asJsonObject }.getOrNull()
    val code = root?.get("code")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }
        ?.asString?.toIntOrNull()
    val httpSuccess = httpCode in 200..299
    val data = root?.get("data")
    if (httpSuccess && (code == null || (code == 0 && data == null))) {
        throw ErpException("ERP 返回结果不完整，请先核对待同步记录后重试", httpCode, retriable = true)
    }
    val message = root?.get("message")?.let { value ->
        when {
            value.isJsonArray -> value.asJsonArray.mapNotNull { runCatching { it.asString }.getOrNull() }.joinToString("；")
            value.isJsonPrimitive -> runCatching { value.asString }.getOrNull()
            else -> null
        }
    }
    if (!httpSuccess || code != 0) {
        val failureCode = if (httpSuccess) code ?: httpCode else httpCode
        val errorData = data?.takeIf { it.isJsonObject }?.asJsonObject
        val errorCode = errorData?.get("errorCode")?.takeIf { it.isJsonPrimitive }?.asString
        throw ErpException(
            erpFailureMessage(message, failureCode),
            failureCode,
            retriable = failureCode in 500..599 || failureCode == 401 || failureCode == 403 || failureCode == 408 || failureCode == 429,
            errorCode = errorCode,
            errorData = errorData,
        )
    }
    return checkNotNull(data)
}
