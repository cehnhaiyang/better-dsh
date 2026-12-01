/**
 * Reading and safely trimming a Session's physical log, shared by the suites that
 * write probe records into a real Session.
 *
 * The log is a container of concatenated zstd frames, and a frame is **not** a
 * unit of ownership: the Host compresses whatever it has buffered into one frame,
 * so a record this suite appended can share a frame with unrelated events the Host
 * appended around it. Removing that frame therefore deletes real history, and the
 * log then reads dense up to the hole and off by one after it — an unloadable
 * Session. That is not hypothetical: it happened once, to a real Session.
 *
 * So trimming is by line, and only when the records to drop form a contiguous
 * tail. Anything else leaves the file exactly as it was.
 *
 * @module msg-edit/verify/log-file
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { constants as zstdConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

/** zstd frame magic, little-endian. */
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Split a concatenated-zstd log into frames and decode each.
 * @param file - the log path.
 * @returns the bytes, the frames with their original line batches, and whether
 *   every frame decoded (`complete`); only a complete read may be rewritten.
 */
export function readFrames(file) {
  const buffer = readFileSync(file)
  const starts = []
  let at = -1
  while ((at = buffer.indexOf(MAGIC, at + 1)) !== -1) starts.push(at)
  const frames = []
  for (let index = 0; index < starts.length; index += 1) {
    const from = starts[index]
    const to = index + 1 < starts.length ? starts[index + 1] : buffer.length
    let text
    try {
      text = zstdDecompressSync(buffer.subarray(from, to)).toString('utf8')
    } catch {
      continue
    }
    frames.push({ from, to, lines: text.split('\n').filter((line) => line !== '') })
  }
  return { buffer, frames, complete: frames.length === starts.length }
}

/**
 * Read one log's parsed rows, header first, skipping any unparsable line.
 * @param file - the log path.
 * @returns the rows, or undefined when a frame did not decode.
 */
export function rowsOf(file) {
  const { frames, complete } = readFrames(file)
  if (!complete) return undefined
  return frames.flatMap((frame) => frame.lines).flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

/**
 * Compress one line batch as a checksummed zstd frame, the way the Host writes them.
 * @param lines - the batch's JSON lines, without a trailing newline.
 * @returns the frame bytes.
 */
function encodeFrame(lines) {
  return zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), {
    params: { [zstdConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

/**
 * Drop every record of one type from a log, if — and only if — dropping them
 * cannot change the seq of any surviving event.
 *
 * The test is that the records form a contiguous tail: every record to drop sits
 * after the last record that stays. Two inert ignorable records left in a log are
 * a cosmetic blemish; a seq gap is a broken Session.
 *
 * @param file - the log to trim.
 * @param type - the plugin record type to drop.
 * @returns whether the records were removed, and why not when they were not.
 */
export function removeTailRecords(file, type) {
  const { frames, complete } = readFrames(file)
  if (!complete) return { removed: 0, reason: 'the log did not decode frame for frame; nothing was changed' }

  const lines = frames.map((frame) => [...frame.lines])
  const rows = lines.flat().map((line) => JSON.parse(line))
  const dropped = rows.filter((row) => row.type === type).map((row) => row.seq)
  if (dropped.length === 0) return { removed: 0 }

  const lastKeptSeq = rows.filter((row) => row.type !== type).at(-1)?.seq ?? -1
  const interior = dropped.filter((seq) => seq <= lastKeptSeq)
  if (interior.length > 0) {
    return {
      removed: 0,
      reason: `the probe records are not a tail (seq ${interior.join(', ')} precede the last real event ${lastKeptSeq}); removing them would leave a seq gap, so the log was left untouched`,
    }
  }

  // A pure tail: drop the lines, then any frame that ends up empty. Frame 0 holds
  // the header and can never become empty.
  const kept = lines
    .map((frameLines) => frameLines.filter((line) => JSON.parse(line).type !== type))
    .map((frameLines, index) => (index === 0 || frameLines.length > 0 ? frameLines : undefined))
    .filter((frameLines) => frameLines !== undefined)
  writeFileSync(file, Buffer.concat(kept.map((frameLines) => encodeFrame(frameLines))))
  return { removed: dropped.length }
}
