/**
 * Task 8: zero-dependency store-only ZIP writer.
 *
 * The test doubles as a tiny store-only unzip reader: it walks the central
 * directory, follows each local header and compares the stored bytes, which is
 * exactly what an external unzip tool does for method 0.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createZip, crc32 } from '../src/zip.js'

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50

/**
 * Read one store-only ZIP archive.
 * @param {Buffer} buffer - archive bytes.
 * @returns {{entries: Array<{name: string, method: number, crc: number, data: Buffer}>, count: number}} parsed archive.
 */
function readZip(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.notEqual(eocd, -1, 'missing end-of-central-directory record')
  assert.equal(buffer.readUInt32LE(eocd), EOCD_SIG)
  const count = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)

  const entries = []
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), CENTRAL_SIG, 'bad central directory signature')
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    const size = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')

    assert.equal(buffer.readUInt32LE(localOffset), LOCAL_SIG, `bad local header for ${name}`)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = buffer.subarray(dataStart, dataStart + size)
    entries.push({ name, method, crc, data: Buffer.from(data) })

    cursor += 46 + nameLength + extraLength + commentLength
  }
  assert.equal(cursor - centralOffset, centralSize, 'central directory size mismatch')
  return { entries, count }
}

test('createZip 输出 PK\\u0003\\u0004 头，条目名与数据可完整读回', () => {
  const archive = createZip([
    { name: 'manifest.json', data: '{"count":1}\n' },
    { name: 'high_任意文件上传_f1.md', data: '# [high] 任意文件上传\n正文\n' },
  ])
  assert.equal(archive.subarray(0, 4).toString('binary'), 'PK\u0003\u0004')
  assert.ok(archive.includes(Buffer.from('manifest.json')))
  assert.ok(archive.includes(Buffer.from('任意文件上传', 'utf8')))

  const { entries, count } = readZip(archive)
  assert.equal(count, 2)
  assert.deepEqual(entries.map((entry) => entry.name), ['manifest.json', 'high_任意文件上传_f1.md'])
  assert.equal(entries[0].method, 0)
  assert.equal(entries[0].data.toString('utf8'), '{"count":1}\n')
  assert.equal(entries[1].data.toString('utf8'), '# [high] 任意文件上传\n正文\n')
})

test('CRC32 与每个条目的 CRC/大小字段一致', () => {
  const text = '发现明细：src/upload.js:20\n'
  const archive = createZip([{ name: 'finding.md', data: text }])
  const expected = crc32(Buffer.from(text, 'utf8'))
  const { entries } = readZip(archive)
  assert.equal(entries[0].crc, expected)
  assert.equal(entries[0].data.length, Buffer.byteLength(text))
  // Known CRC-32 vector: "123456789" → 0xCBF43926.
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
})

test('空归档只有 end-of-central-directory 记录', () => {
  const archive = createZip([])
  assert.equal(archive.length, 22)
  assert.equal(archive.readUInt32LE(0), EOCD_SIG)
  assert.equal(archive.readUInt16LE(8), 0)
  assert.equal(archive.readUInt16LE(10), 0)
  const { entries } = readZip(archive)
  assert.deepEqual(entries, [])
})

test('createZip 拒绝无名条目', () => {
  assert.throws(() => createZip([{ name: '', data: 'x' }]), /name is required/)
})
