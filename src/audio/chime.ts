/**
 * 纯 Web Audio API 空灵星尘汇聚音效合成器：
 * 零外部音频资源依赖，在抓拍汇聚 3D 粒子面容瞬间触发柔缓泛音和弦与星尘扫频。
 */
let sharedCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!sharedCtx) {
    try {
      sharedCtx = new Ctor()
    } catch {
      return null
    }
  }
  if (sharedCtx.state === 'suspended') {
    void sharedCtx.resume().catch(() => {})
  }
  return sharedCtx
}

/** 播放空灵星尘汇聚和弦（约 1.8 秒柔缓衰减） */
export function playPortraitChime(muted = false): void {
  if (muted) return
  const ctx = getAudioContext()
  if (!ctx) return

  try {
    const now = ctx.currentTime
    const master = ctx.createGain()
    master.gain.setValueAtTime(0.0001, now)
    master.gain.exponentialRampToValueAtTime(0.22, now + 0.08)
    master.gain.exponentialRampToValueAtTime(0.0001, now + 1.95)
    master.connect(ctx.destination)

    // 1. 错落上升的空灵五声泛音和弦 (C5, G5, B5, D6)
    const freqs = [523.25, 783.99, 987.77, 1174.66]
    freqs.forEach((freq, idx) => {
      const start = now + idx * 0.065
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = idx % 2 === 0 ? 'sine' : 'triangle'
      osc.frequency.setValueAtTime(freq * 0.985, start)
      osc.frequency.exponentialRampToValueAtTime(freq, start + 0.22)

      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(0.16 / (idx * 0.35 + 1), start + 0.09)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.55)

      osc.connect(gain)
      gain.connect(master)
      osc.start(start)
      osc.stop(start + 1.65)
    })

    // 2. 柔缓星尘气流带通扫频
    const sampleCount = Math.floor(ctx.sampleRate * 0.9)
    const noiseBuf = ctx.createBuffer(1, sampleCount, ctx.sampleRate)
    const ch = noiseBuf.getChannelData(0)
    for (let i = 0; i < sampleCount; i++) {
      ch[i] = (Math.random() * 2 - 1) * Math.sin((i / sampleCount) * Math.PI)
    }

    const noise = ctx.createBufferSource()
    noise.buffer = noiseBuf
    const filter = ctx.createBiquadFilter()
    filter.type = 'bandpass'
    filter.Q.value = 3.2
    filter.frequency.setValueAtTime(420, now)
    filter.frequency.exponentialRampToValueAtTime(2400, now + 0.72)

    const noiseGain = ctx.createGain()
    noiseGain.gain.setValueAtTime(0.0001, now)
    noiseGain.gain.exponentialRampToValueAtTime(0.09, now + 0.16)
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.88)

    noise.connect(filter)
    filter.connect(noiseGain)
    noiseGain.connect(master)
    noise.start(now)
    noise.stop(now + 0.92)
  } catch {
    // 浏览器自动播放受限时静默忽略
  }
}
