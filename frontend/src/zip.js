// 「文档」页要提供 skill 包下载。整个包就两个文本文件(16KB),为了一个 zip 拉
// 第三方依赖不值当,所以这里手写一个只做 "stored"(不压缩) 的 zip 打包器:
// 格式合法,系统自带的解压工具、unzip、Python zipfile 都能开。
//
// 参考: APPNOTE.TXT 的 local file header / central directory / EOCD 三段结构。

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// files: [{ name, text }] —— name 里带目录,例如 'revision-board-cards/SKILL.md'
export function makeZip(files) {
  const enc = new TextEncoder()
  const entries = files.map((f) => {
    const name = enc.encode(f.name)
    const data = enc.encode(f.text)
    return { name, data, crc: crc32(data), offset: 0 }
  })
  const localSize = entries.reduce((n, e) => n + 30 + e.name.length + e.data.length, 0)
  const centralSize = entries.reduce((n, e) => n + 46 + e.name.length, 0)
  const buf = new Uint8Array(localSize + centralSize + 22)
  const view = new DataView(buf.buffer)
  let off = 0
  const u16 = (v) => { view.setUint16(off, v, true); off += 2 }
  const u32 = (v) => { view.setUint32(off, v, true); off += 4 }
  const raw = (b) => { buf.set(b, off); off += b.length }

  for (const e of entries) {
    e.offset = off
    u32(0x04034b50)      // local file header signature
    u16(20); u16(0x0800) // version needed, UTF-8 文件名标志位
    u16(0); u16(0); u16(0) // method 0 = stored, 时间/日期留 0(包里的文件按解压时刻算)
    u32(e.crc); u32(e.data.length); u32(e.data.length)
    u16(e.name.length); u16(0)
    raw(e.name); raw(e.data)
  }
  const centralStart = off
  for (const e of entries) {
    u32(0x02014b50)      // central directory header
    u16(20); u16(20); u16(0x0800)
    u16(0); u16(0); u16(0) // method / 时间 / 日期
    u32(e.crc); u32(e.data.length); u32(e.data.length)
    u16(e.name.length); u16(0); u16(0)
    u16(0); u16(0); u32(0) // 盘号 / 内部属性 / 外部属性
    u32(e.offset)
    raw(e.name)
  }
  // 中央目录的大小必须在写 EOCD 之前先算好: 下面每写一个字段 off 都会往前走,
  // 等到写 cdSize 那一行再取 off 就会多算 12 字节,解压工具直接判为坏包。
  const cdSize = off - centralStart
  u32(0x06054b50)      // end of central directory
  u16(0); u16(0)
  u16(entries.length); u16(entries.length)
  u32(cdSize); u32(centralStart)
  u16(0)               // 注释长度

  return new Blob([buf], { type: 'application/zip' })
}
