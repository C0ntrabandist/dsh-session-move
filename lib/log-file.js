/**
 * Format-aware rewriting of one current (v4) JSONL Session log.
 *
 * The DSH JSONL backend stores a header line in the first Zstandard frame and
 * each later append batch in further independent frames. Only the header frame
 * is recompressed here; every event frame is retained byte-for-byte. Plain
 * JSONL follows the same principle on the first line.
 */
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

function fail(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.code = code
  return error
}

/**
 * Locate complete frames in a concatenated Zstandard stream without
 * decompressing block payloads. Mirrors the bundled persistence backend.
 * @param {Buffer} buffer
 * @returns {{ frames: Array<{ start: number, end: number }>, tornStart?: number }}
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw fail('session-move/corrupt-log', `invalid Zstandard frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw fail('session-move/corrupt-log', `reserved Zstandard frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw fail('session-move/corrupt-log', `reserved Zstandard block type at byte ${offset - 3}`)
      }
      offset += blockType === 0x01 ? 1 : blockSize
      if (offset > buffer.length) return { frames, tornStart: start }
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

function parseHeaderText(text, id) {
  let header
  try {
    header = JSON.parse(text)
  } catch (cause) {
    throw fail('session-move/corrupt-log', 'the session header is not valid JSON', cause)
  }
  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw fail('session-move/corrupt-log', 'the session header is not a JSON object')
  }
  if (header.type !== 'session' || header.id !== id || header.version !== 4) {
    throw fail('session-move/unsupported-format', 'the selected log is not a v4 session log with the expected identity')
  }
  return header
}

/**
 * Read and validate the header from a current log buffer.
 * @param {Buffer} buffer
 * @param {{ compressed: boolean, id: string }} options
 * @returns {Record<string, unknown>}
 */
export function readLogHeader(buffer, { compressed, id }) {
  if (compressed) {
    const { frames, tornStart } = scanZstdFrames(buffer)
    if (tornStart !== undefined || frames.length === 0) {
      throw fail('session-move/corrupt-log', 'the compressed session log has no complete frames')
    }
    let head
    try {
      head = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)).toString('utf8')
    } catch (cause) {
      throw fail('session-move/corrupt-log', 'the session header frame could not be decompressed', cause)
    }
    const newline = head.indexOf('\n')
    if (newline < 0) throw fail('session-move/corrupt-log', 'the session header frame has no line terminator')
    return parseHeaderText(head.slice(0, newline), id)
  }
  const newline = buffer.indexOf(0x0A)
  if (newline < 0) throw fail('session-move/corrupt-log', 'the session header line has no terminator')
  return parseHeaderText(buffer.subarray(0, newline).toString('utf8'), id)
}

/**
 * Rewrite only the header's cwd, verify the complete logical log is unchanged
 * otherwise, and return the replacement bytes.
 * @param {Buffer} buffer original complete file bytes.
 * @param {{ compressed: boolean, id: string, oldCwd: string, newCwd: string }} options
 * @returns {Buffer}
 */
export function rewriteHeaderCwd(buffer, { compressed, id, oldCwd, newCwd }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw fail('session-move/corrupt-log', 'the session log is empty')
  }
  if (typeof newCwd !== 'string' || newCwd.length === 0) {
    throw fail('session-move/invalid-request', 'the destination cwd must be a non-empty string')
  }

  let header
  let next
  try {
    if (compressed) {
      const { frames, tornStart } = scanZstdFrames(buffer)
      if (tornStart !== undefined) {
        throw fail('session-move/corrupt-log', 'the compressed session log ends in an incomplete frame')
      }
      if (frames.length === 0) {
        throw fail('session-move/corrupt-log', 'the compressed session log contains no frames')
      }
      const headBytes = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end))
      const headText = headBytes.toString('utf8')
      const newline = headText.indexOf('\n')
      if (newline < 0 || newline !== headText.length - 1) {
        throw fail('session-move/unsupported-format', 'the first compressed frame is not exactly one session header line')
      }
      header = parseHeaderText(headText.slice(0, newline), id)
      if (header.cwd !== oldCwd) {
        throw fail('session-move/unsupported-storage', 'the session header cwd does not match the workspace being moved from')
      }
      const changed = { ...header, cwd: newCwd }
      const newHead = Buffer.from(JSON.stringify(changed) + '\n', 'utf8')
      const newFrame = zstdCompressSync(newHead, CHECKSUM_OPTIONS)
      next = Buffer.concat([newFrame, buffer.subarray(frames[0].end)])
      const newScan = scanZstdFrames(next)
      if (newScan.tornStart !== undefined || newScan.frames.length !== frames.length) {
        throw fail('session-move/corrupt-log', 'the rewritten compressed log failed structural verification')
      }
    } else {
      const newline = buffer.indexOf(0x0A)
      if (newline < 0) throw fail('session-move/corrupt-log', 'the session header line has no terminator')
      header = parseHeaderText(buffer.subarray(0, newline).toString('utf8'), id)
      if (header.cwd !== oldCwd) {
        throw fail('session-move/unsupported-storage', 'the session header cwd does not match the workspace being moved from')
      }
      const changed = { ...header, cwd: newCwd }
      next = Buffer.concat([Buffer.from(JSON.stringify(changed) + '\n', 'utf8'), buffer.subarray(newline + 1)])
    }

    const oldWhole = compressed ? zstdDecompressSync(buffer) : buffer
    const newWhole = compressed ? zstdDecompressSync(next) : next
    const oldLines = oldWhole.toString('utf8').split('\n')
    const newLines = newWhole.toString('utf8').split('\n')
    if (oldLines.length !== newLines.length) {
      throw fail('session-move/corrupt-log', 'the rewritten log changed the number of logical lines')
    }
    for (let index = 1; index < oldLines.length; index++) {
      if (oldLines[index] !== newLines[index]) {
        throw fail('session-move/corrupt-log', `the rewritten log changed event line ${index}`)
      }
    }
    const verified = JSON.parse(newLines[0])
    if (verified.type !== 'session' || verified.id !== id || verified.version !== 4
      || verified.cwd !== newCwd || verified.createdAt !== header.createdAt
      || verified.isSeeded !== header.isSeeded) {
      throw fail('session-move/corrupt-log', 'the rewritten session header failed verification')
    }
    return next
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('session-move/')) throw error
    throw fail('session-move/corrupt-log', `could not rewrite the session header: ${error instanceof Error ? error.message : String(error)}`, error)
  }
}
