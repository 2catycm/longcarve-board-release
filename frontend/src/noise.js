// 番茄钟白噪声 — Web Audio 生成,零依赖,无需音频文件。
// 三种噪声: 白(white) / 粉(pink,Paul Kellet 滤波器) / 布朗(brown)。
// 全局单例: 同一时刻最多一个 AudioContext + 一个噪声源。

let ctx = null
let src = null
let gain = null

function ensureCtx() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)()
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  return ctx
}

function makeBuffer(c, kind, seconds = 2) {
  const rate = c.sampleRate
  const buf = c.createBuffer(1, Math.floor(rate * seconds), rate)
  const d = buf.getChannelData(0)
  if (kind === 'pink') {
    // Paul Kellet 粉噪声近似
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0
    for (let i = 0; i < d.length; i++) {
      const w = Math.random() * 2 - 1
      b0 = 0.99886 * b0 + w * 0.0555179
      b1 = 0.99332 * b1 + w * 0.0750759
      b2 = 0.96900 * b2 + w * 0.1538520
      b3 = 0.86650 * b3 + w * 0.3104856
      b4 = 0.55000 * b4 + w * 0.5329522
      b5 = -0.7616 * b5 - w * 0.0168980
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11
      b6 = w * 0.115926
    }
  } else if (kind === 'brown') {
    let last = 0
    for (let i = 0; i < d.length; i++) {
      const w = Math.random() * 2 - 1
      last = (last + 0.02 * w) / 1.02
      d[i] = last * 3.5
    }
  } else {
    // white
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1
  }
  return buf
}

export function startNoise(kind, volume = 0.12) {
  stopNoise()
  if (!kind) return
  const c = ensureCtx()
  const buf = makeBuffer(c, kind)
  src = c.createBufferSource()
  src.buffer = buf
  src.loop = true
  gain = c.createGain()
  gain.gain.value = volume
  src.connect(gain)
  gain.connect(c.destination)
  src.start()
}

export function stopNoise() {
  if (src) {
    try { src.stop() } catch { /* 已停止 */ }
    src.disconnect()
    src = null
  }
  if (gain) {
    gain.disconnect()
    gain = null
  }
}

export function noiseOn() {
  return !!src
}
