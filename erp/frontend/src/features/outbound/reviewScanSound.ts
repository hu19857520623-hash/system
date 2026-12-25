export type ReviewScanTone =
  | 'relabel_ok'
  | 'no_relabel_ok'
  | 'wrong_sku'
  | 'overscan'
  | 'missing_label'
  | 'order_complete'

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new Ctor()
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => undefined)
  }
  return sharedAudioCtx
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  type: OscillatorType,
  gainPeak: number,
) {
  const now = ctx.currentTime + startOffsetSec
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = type
  osc.frequency.setValueAtTime(freq, now)
  gain.gain.setValueAtTime(0.0001, now)
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.01)
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec)
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(now)
  osc.stop(now + durationSec + 0.02)
}

/** Plays high-contrast warehouse feedback sounds using Web Audio API (no external audio files). */
export function playReviewScanSound(tone: ReviewScanTone, enabled = true): void {
  if (!enabled) return
  try {
    const ctx = getAudioContext()
    if (!ctx) return
    switch (tone) {
      case 'relabel_ok':
        // Crisp upward chime: matched & printing label
        scheduleTone(ctx, 1046.5, 0, 0.09, 'sine', 0.28)
        scheduleTone(ctx, 1318.5, 0.08, 0.13, 'sine', 0.28)
        break
      case 'no_relabel_ok':
        // Light double beep: matched, no label print
        scheduleTone(ctx, 880, 0, 0.07, 'sine', 0.22)
        scheduleTone(ctx, 880, 0.1, 0.08, 'sine', 0.22)
        break
      case 'wrong_sku':
        // Unmistakable loud 3-burst low alarm: SKU does not belong to this order
        scheduleTone(ctx, 220, 0, 0.16, 'sawtooth', 0.36)
        scheduleTone(ctx, 196, 0.2, 0.16, 'sawtooth', 0.36)
        scheduleTone(ctx, 180, 0.4, 0.24, 'sawtooth', 0.38)
        break
      case 'overscan':
        // Double warning buzz: already scanned full quantity
        scheduleTone(ctx, 340, 0, 0.14, 'square', 0.26)
        scheduleTone(ctx, 290, 0.18, 0.18, 'square', 0.26)
        break
      case 'missing_label':
        // Descending alert: label file missing or print failed
        scheduleTone(ctx, 520, 0, 0.12, 'triangle', 0.32)
        scheduleTone(ctx, 280, 0.14, 0.22, 'sawtooth', 0.32)
        break
      case 'order_complete':
        // Celebratory 3-note chord: 100% scanned
        scheduleTone(ctx, 523.25, 0, 0.11, 'sine', 0.26)
        scheduleTone(ctx, 659.25, 0.1, 0.11, 'sine', 0.26)
        scheduleTone(ctx, 783.99, 0.2, 0.22, 'sine', 0.3)
        break
    }
  } catch {
    // Ignore audio autoplay / browser restriction errors
  }
}
