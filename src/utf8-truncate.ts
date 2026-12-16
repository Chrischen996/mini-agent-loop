/**
 * Largest prefix length <= `limit` that does not split a UTF-8 sequence.
 *
 * Output caps are byte-based, but decoding a prefix that ends inside a
 * multi-byte code point yields U+FFFD (�). When the next byte is a
 * continuation byte, back up to the sequence's lead byte and exclude the
 * whole incomplete code point.
 */
export function safeUtf8PrefixLength(buffer: Buffer, limit: number): number {
  let end = Math.max(0, Math.min(limit, buffer.length));
  if (end === buffer.length) return end;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return end;
}
