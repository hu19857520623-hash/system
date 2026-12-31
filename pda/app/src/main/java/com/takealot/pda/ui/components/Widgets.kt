package com.takealot.pda.ui.components

import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.takealot.pda.PdaApp
import com.takealot.pda.data.AppLanguage
import com.takealot.pda.ui.theme.PdaAccent
import com.takealot.pda.ui.theme.PdaErr
import com.takealot.pda.ui.theme.PdaMuted
import com.takealot.pda.ui.theme.PdaOk
import com.takealot.pda.ui.theme.PdaSku
import com.takealot.pda.ui.theme.PdaSurface
import com.takealot.pda.ui.theme.PdaSurface2
import com.takealot.pda.ui.theme.PdaText
import com.takealot.pda.ui.theme.PdaWarn
import kotlinx.coroutines.delay
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

private val TKL_PREFIX_REGEX = Regex("(?<![a-zA-Z0-9_-])TKL\\d+-(?=[a-zA-Z0-9_-])", RegexOption.IGNORE_CASE)

/**
 * 复用单个 ToneGenerator 与后台音频线程，避免每次扫码在主线程反复创建/销毁 AudioTrack 造成 50~150ms 卡顿。
 */
private object PdaAudioFeedback {
    private val executor = Executors.newSingleThreadExecutor { task ->
        Thread(task, "pda-audio-feedback").apply { isDaemon = true }
    }
    private val seq = AtomicLong(0)
    private var toneGenerator: ToneGenerator? = null
    private var cachedVibrator: Vibrator? = null

    private fun ensureTone(): ToneGenerator? {
        toneGenerator?.let { return it }
        return runCatching {
            ToneGenerator(AudioManager.STREAM_NOTIFICATION, 80).also { toneGenerator = it }
        }.getOrNull()
    }

    private fun ensureVibrator(context: android.content.Context): Vibrator? {
        cachedVibrator?.let { return it }
        val appCtx = context.applicationContext
        val v = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            appCtx.getSystemService(VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            appCtx.getSystemService(Vibrator::class.java)
        }
        if (v != null) cachedVibrator = v
        return v
    }

    fun play(context: android.content.Context, ok: Boolean, pickCounted: Boolean) {
        val token = seq.incrementAndGet()
        val appCtx = context.applicationContext
        executor.execute {
            if (seq.get() != token) return@execute
            runCatching {
                val vibrator = ensureVibrator(appCtx)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    val effect = if (ok) VibrationEffect.createOneShot(35, VibrationEffect.DEFAULT_AMPLITUDE)
                    else VibrationEffect.createWaveform(longArrayOf(0, 70, 45, 110), -1)
                    vibrator?.vibrate(effect)
                } else {
                    @Suppress("DEPRECATION")
                    if (ok) vibrator?.vibrate(35L)
                    else vibrator?.vibrate(longArrayOf(0, 70, 45, 110), -1)
                }
            }
            runCatching {
                val tone = ensureTone() ?: return@execute
                tone.stopTone()
                if (ok) {
                    tone.startTone(ToneGenerator.TONE_PROP_ACK, if (pickCounted) 55 else 65)
                    if (pickCounted) {
                        Thread.sleep(95)
                        if (seq.get() == token) {
                            tone.startTone(ToneGenerator.TONE_PROP_ACK, 55)
                        }
                    }
                } else {
                    tone.startTone(ToneGenerator.TONE_PROP_NACK, 140)
                }
            }.onFailure {
                runCatching { toneGenerator?.release() }
                toneGenerator = null
            }
        }
    }
}

data class Feedback(
    val ok: Boolean,
    val message: String,
    val processing: Boolean = false,
    val pickCounted: Boolean = false,
    val eventId: Long = System.nanoTime(),
)

@Composable
fun ScanField(
    value: String,
    onValueChange: (String) -> Unit,
    onSubmit: () -> Unit,
    label: String,
    enabled: Boolean = true,
    autoFocus: Boolean = false,
    showKeyboardOnFocus: Boolean = false,
    focusNonce: Any = Unit,
) {
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(autoFocus, enabled, focusNonce) {
        if (autoFocus && enabled) {
            delay(10)
            runCatching { focus.requestFocus() }
            keyboard?.hide()
        }
    }
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = Modifier.fillMaxWidth().focusRequester(focus).onPreviewKeyEvent { event ->
            if (enabled && (event.key == Key.Enter || event.key == Key.NumPadEnter)) {
                if (event.type == KeyEventType.KeyDown) onSubmit()
                true
            } else false
        },
        enabled = enabled,
        singleLine = true,
        label = { Text(label) },
        keyboardOptions = KeyboardOptions(
            imeAction = ImeAction.Done,
            keyboardType = KeyboardType.Ascii,
            showKeyboardOnFocus = showKeyboardOnFocus,
        ),
        keyboardActions = KeyboardActions(onDone = { onSubmit() }),
        colors = fieldColors(),
    )
}

@Composable
fun fieldColors() = OutlinedTextFieldDefaults.colors(
    focusedBorderColor = PdaAccent, unfocusedBorderColor = PdaMuted.copy(alpha = 0.5f),
    focusedLabelColor = PdaAccent, cursorColor = PdaAccent,
    focusedTextColor = PdaText, unfocusedTextColor = PdaText,
)

@Composable
fun LanguageSwitcher() {
    val current = PdaApp.instance.language.language
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        AppLanguage.entries.forEach { language ->
            val selected = current == language
            Box(
                Modifier.weight(1f).height(44.dp)
                    .background(if (selected) PdaAccent else PdaSurface2, RoundedCornerShape(10.dp))
                    .clickable { PdaApp.instance.language.set(language) },
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    language.label,
                    color = if (selected) Color(0xFF1A1204) else PdaText,
                    fontSize = 13.sp,
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                )
            }
        }
    }
}

@Composable
fun BigButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, color: Color = PdaAccent) {
    Button(
        onClick = onClick, enabled = enabled,
        modifier = modifier.fillMaxWidth().height(52.dp).focusProperties { canFocus = false },
        shape = RoundedCornerShape(10.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = color, contentColor = Color(0xFF1A1204),
            disabledContainerColor = PdaSurface2, disabledContentColor = PdaMuted,
        ),
    ) { Text(text, fontSize = 16.sp) }
}

@Composable
fun FeedbackBar(feedback: Feedback?) {
    if (feedback == null) return
    val context = LocalContext.current
    LaunchedEffect(feedback.eventId) {
        if (feedback.processing) return@LaunchedEffect
        PdaAudioFeedback.play(context, feedback.ok, feedback.pickCounted)
    }
    Box(
        Modifier.fillMaxWidth()
            .background(
                when {
                    feedback.processing -> PdaWarn.copy(alpha = 0.18f)
                    feedback.ok -> PdaOk.copy(alpha = 0.18f)
                    else -> PdaErr.copy(alpha = 0.18f)
                },
                RoundedCornerShape(8.dp),
            )
            .padding(12.dp),
    ) {
        Text(
            feedback.message.replace(TKL_PREFIX_REGEX, ""),
            color = when {
                feedback.processing -> PdaWarn
                feedback.ok -> PdaOk
                else -> PdaErr
            },
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
fun ScanQueueStatus(pendingCount: Int, busy: Boolean) {
    if (!busy && pendingCount <= 0) return
    val text = if (busy) {
        if (pendingCount > 0) "正在处理 · 后面排队 $pendingCount 条" else "正在处理，结果确认前请勿重复扫描"
    } else {
        "待处理 $pendingCount 条"
    }
    Text(text, color = PdaWarn, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
}

@Composable
fun ScanReceiptStatus(code: String, busy: Boolean, pendingCount: Int) {
    if (code.isNotBlank()) Text(
        "已读取：$code · ${if (busy || pendingCount > 0) "等待作业确认" else "处理结果见下方"}",
        color = PdaMuted, fontSize = 12.sp,
    )
}

@Composable
fun StatusChip(text: String, tone: String = "info") {
    val bg = when (tone) { "ok" -> PdaOk.copy(alpha = 0.2f); "err" -> PdaErr.copy(alpha = 0.2f); "warn" -> PdaWarn.copy(alpha = 0.2f); else -> PdaSurface2 }
    val fg = when (tone) { "ok" -> PdaOk; "err" -> PdaErr; "warn" -> PdaWarn; else -> PdaMuted }
    Text(text, color = fg, fontSize = 12.sp, modifier = Modifier.background(bg, RoundedCornerShape(6.dp)).padding(horizontal = 8.dp, vertical = 4.dp))
}

@Composable
fun Panel(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Column(modifier.fillMaxWidth().background(PdaSurface, RoundedCornerShape(12.dp)).padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { content() }
}

@Composable
fun DocumentCard(
    typeLabel: String,
    number: String,
    accent: Color,
    modifier: Modifier = Modifier,
    status: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    val clickModifier = if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier
    Row(
        modifier.fillMaxWidth()
            .background(PdaSurface, RoundedCornerShape(12.dp))
            .border(1.dp, accent.copy(alpha = 0.35f), RoundedCornerShape(12.dp))
            .then(clickModifier),
    ) {
        Box(Modifier.width(5.dp).height(96.dp).background(accent, RoundedCornerShape(topStart = 12.dp, bottomStart = 12.dp)))
        Column(Modifier.weight(1f).padding(12.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(typeLabel, color = accent, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                    Text(number, color = PdaText, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                }
                status?.invoke()
            }
            content()
        }
    }
}

@Composable
fun SkuCard(
    sku: String,
    progress: String,
    done: Boolean,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
    content: @Composable () -> Unit,
) {
    val borderColor = if (selected) PdaSku else PdaSku.copy(alpha = 0.22f)
    Column(
        modifier.fillMaxWidth()
            .background(if (selected) PdaSurface2 else PdaSurface, RoundedCornerShape(10.dp))
            .border(if (selected) 2.dp else 1.dp, borderColor, RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Column {
                Text("SKU", color = PdaSku, fontSize = 10.sp, fontWeight = FontWeight.Bold)
                Text(sku, color = PdaText, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
            }
            StatusChip(progress, if (done) "ok" else "warn")
        }
        content()
    }
}

@Composable
fun KeyValue(label: String, value: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        Text(label, color = PdaMuted, fontSize = 13.sp)
        Text(value, color = PdaText, fontSize = 14.sp)
    }
}

@Composable
fun RowScope.QtyButton(label: String, enabled: Boolean = true, onClick: () -> Unit) {
    Button(
        onClick = onClick, enabled = enabled, modifier = Modifier.weight(1f).height(44.dp).focusProperties { canFocus = false },
        colors = ButtonDefaults.buttonColors(containerColor = PdaSurface2, contentColor = PdaText),
        shape = RoundedCornerShape(8.dp),
    ) { Text(label, fontSize = 18.sp) }
}
