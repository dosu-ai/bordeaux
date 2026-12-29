/** A part of a file, by its first and last bytes, both counted. */
export type ByteRange = { start: number; end: number }

/**
 * What a `Range` header asks of a file of `size` bytes: one part of it, `'unsatisfiable'` when
 * none of what it asks is there, or null for the whole file. A header this doesn't read (another
 * unit, several parts, or one it can't parse) is null too: a server may answer any `Range` with
 * the whole file, and a player that asked for one part takes it.
 */
export function byteRange(header: string | null | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  // No room for spaces inside, as the header's grammar has none: with it, a long run of them takes quadratic time to refuse.
  const asked = header?.trim().match(/^bytes=(\d*)-(\d*)$/i)
  if (!asked) return null
  const [first, last] = [asked[1]!, asked[2]!]
  if (first === '' && last === '') return null
  if (first === '') {
    // The last `last` bytes: all of them for a file that's shorter, and none of an empty one.
    const suffix = Number(last)
    if (suffix === 0 || size === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(first)
  if (start >= size) return 'unsatisfiable'
  const end = last === '' ? size - 1 : Number(last)
  if (end < start) return null
  return { start, end: Math.min(end, size - 1) }
}

/** The `Range` header that asks for `range`. */
export const rangeHeader = (range: ByteRange) => `bytes=${range.start}-${range.end}`

/** The part a `content-range` says a 206 holds, and of how many bytes: null for one it doesn't say. */
export function contentRange(header: string | null): (ByteRange & { size: number }) | null {
  const said = header?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
  return said ? { start: Number(said[1]), end: Number(said[2]), size: Number(said[3]) } : null
}

/** `range` of `data`, which holds the whole file: a stream is read only up to the part's end. */
export function sliceBytes(data: Uint8Array | ReadableStream<Uint8Array>, range: ByteRange): Uint8Array | ReadableStream<Uint8Array> {
  if (data instanceof Uint8Array) return data.subarray(range.start, range.end + 1)
  const reader = data.getReader()
  let at = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const read = await reader.read()
        if (read.done) return controller.close()
        const chunk = read.value
        const [from, to] = [at, at + chunk.byteLength]
        at = to
        if (to <= range.start) continue
        controller.enqueue(chunk.subarray(Math.max(0, range.start - from), Math.min(chunk.byteLength, range.end + 1 - from)))
        if (to > range.end) {
          controller.close()
          await reader.cancel().catch(() => {})
        }
        return
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}
