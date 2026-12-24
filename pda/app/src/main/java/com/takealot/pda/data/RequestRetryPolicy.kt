package com.takealot.pda.data

import com.google.gson.JsonElement
import java.io.IOException
import java.util.Collections
import java.util.LinkedHashMap

/**
 * Client-side anti-replay & in-flight deduplication guard keyed by clientRequestId.
 * - Blocks concurrent duplicate mutations carrying the same clientRequestId.
 * - Blocks accidental local replay of an already-acknowledged clientRequestId.
 */
internal class InFlightRequestGuard(private val maxConfirmedHistory: Int = 512) {
    private val inFlight = Collections.synchronizedSet(mutableSetOf<String>())
    private val confirmed = object : LinkedHashMap<String, Long>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean =
            size > maxConfirmedHistory
    }

    fun acquire(clientRequestId: String?) {
        val key = clientRequestId?.trim().orEmpty()
        if (key.isEmpty()) return
        synchronized(confirmed) {
            if (confirmed.containsKey(key)) {
                throw ErpException("该作业请求已确认，无需重复提交", retriable = false)
            }
        }
        if (!inFlight.add(key)) {
            throw ErpException("该请求正在提交中，请勿重复操作", retriable = true)
        }
    }

    fun markConfirmed(clientRequestId: String?) {
        val key = clientRequestId?.trim().orEmpty()
        if (key.isEmpty()) return
        synchronized(confirmed) {
            confirmed[key] = System.currentTimeMillis()
        }
    }

    fun release(clientRequestId: String?) {
        val key = clientRequestId?.trim().orEmpty()
        if (key.isEmpty()) return
        inFlight.remove(key)
    }

    fun isConfirmed(clientRequestId: String?): Boolean {
        val key = clientRequestId?.trim().orEmpty()
        if (key.isEmpty()) return false
        synchronized(confirmed) {
            return confirmed.containsKey(key)
        }
    }
}

internal fun extractClientRequestId(body: Any?): String? {
    return when (body) {
        is Map<*, *> -> (body["clientRequestId"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
        is JsonElement -> if (body.isJsonObject) {
            body.asJsonObject.get("clientRequestId")
                ?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }
                ?.asString?.trim()?.takeIf { it.isNotEmpty() }
        } else null
        else -> null
    }
}

internal fun isTransientRetryableFailure(error: Throwable): Boolean {
    if (error is IOException) return true
    if (error is ErpException) {
        return error.retriable && (error.code <= 0 || error.code in setOf(408, 429, 502, 503, 504))
    }
    return false
}

/**
 * Executes an HTTP call with bounded exponential backoff ONLY when the call is safe to retry
 * (GET requests, or POST mutations carrying a non-blank idempotency clientRequestId).
 */
internal fun <T> executeWithSafeRetry(
    isIdempotent: Boolean,
    maxExtraAttempts: Int = 2,
    backoffMs: List<Long> = listOf(400L, 1000L),
    sleep: (Long) -> Unit = { Thread.sleep(it) },
    block: () -> T,
): T {
    val allowedRetries = if (isIdempotent) maxExtraAttempts.coerceAtLeast(0) else 0
    var attempt = 0
    while (true) {
        try {
            return block()
        } catch (e: Throwable) {
            if (attempt >= allowedRetries || !isTransientRetryableFailure(e)) {
                throw e
            }
            val delay = backoffMs.getOrElse(attempt) { backoffMs.lastOrNull() ?: 500L }
            attempt++
            if (delay > 0) {
                try {
                    sleep(delay)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw e
                }
            }
        }
    }
}
