/**
 * Minimal store-only (method 0) ZIP writer.
 *
 * The plugin ships with no runtime dependencies, so a findings bundle cannot
 * pull in an archiver. Store-only entries are enough for the Markdown bundle
 * (`md-zip`): no compression means every byte stays inspectable, and the
 * container is still a normal ZIP every unzip tool accepts. Timestamps are
 * fixed to the DOS epoch (1980-01-01) so two exports of the same findings are
 * byte-identical.
 */

/** Pre-computed CRC-32 lookup table (IEEE 802.3 polynomial, reflected). */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

/** ZIP general-purpose flag: file names are UTF-8, not CP437. */
const FLAG_UTF8 = 0x0800
/** DOS date 1980-01-01 (year offset 0, month 1, day 1); time 00:00:00. */
const DOS_DATE = 0x0021
const DOS_TIME = 0

/**
 * Compute the CRC-32 of one byte buffer.
 * @param {Uint8Array|string} input - bytes or UTF-8 text.
 * @returns {number} unsigned 32-bit checksum.
 */
export function crc32(input) {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Coerce one entry's data to a Buffer without copying when it already is one.
 * @param {unknown} data - string, Buffer or Uint8Array.
 * @returns {Buffer} entry bytes.
 */
function asBuffer(data) {
  if (Buffer.isBuffer(data)) return data
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  if (data instanceof Uint8Array) return Buffer.from(data)
  return Buffer.from(String(data ?? ''), 'utf8')
}

/**
 * Build one store-only ZIP archive.
 *
 * Entry order is preserved, which keeps the output deterministic for tests and
 * diffs. Names are written verbatim as UTF-8; callers own any sanitization.
 * @param {Array<{name: string, data: string|Buffer|Uint8Array}>} entries - files to store.
 * @returns {Buffer} complete ZIP archive.
 */
export function createZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0

  for (const entry of entries ?? []) {
    if (!entry || typeof entry.name !== 'string' || entry.name === '') {
      throw new TypeError('zip entry name is required')
    }
    const name = Buffer.from(entry.name, 'utf8')
    const data = asBuffer(entry.data)
    const crc = crc32(data)

    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed to extract (2.0)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(0, 8) // method: store
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18) // compressed size == size (store)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28) // extra field length
    name.copy(local, 30)
    locals.push(local, data)

    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by (2.0)
    central.writeUInt16LE(20, 6) // version needed to extract
    central.writeUInt16LE(FLAG_UTF8, 8)
    central.writeUInt16LE(0, 10) // method: store
    central.writeUInt16LE(DOS_TIME, 12)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk number start
    central.writeUInt16LE(0, 36) // internal attributes
    central.writeUInt32LE(0, 38) // external attributes
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centrals.push(central)

    offset += local.length + data.length
  }

  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4) // this disk
  end.writeUInt16LE(0, 6) // disk with central directory
  end.writeUInt16LE(entries?.length ?? 0, 8) // entries on this disk
  end.writeUInt16LE(entries?.length ?? 0, 10) // entries total
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20) // comment length

  return Buffer.concat([...locals, ...centrals, end])
}
