/**
 * Older apps fold lines after a number of bytes, which can split a UTF-8 character. Only those
 * folds are joined here; the parsers join the rest.
 */
function joinSplitCharacters(bytes: Uint8Array): Uint8Array {
  const joined = new Uint8Array(bytes.length)
  let length = 0
  for (let i = 0; i < bytes.length; i++) {
    const lf = bytes[i] === 0x0d ? i + 1 : i
    const folded = bytes[lf] === 0x0a && (bytes[lf + 1] === 0x20 || bytes[lf + 1] === 0x09)
    if (folded && i > 0 && bytes[i - 1]! >= 0x80 && (bytes[lf + 2]! & 0xc0) === 0x80) i = lf + 1
    else joined[length++] = bytes[i]!
  }
  return joined.subarray(0, length)
}

/** An import file's text: UTF-8, or Windows-1252 (older Outlook files) when it is not valid UTF-8. */
export async function readImportText(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  for (const read of [() => bytes, () => joinSplitCharacters(bytes)]) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(read())
    } catch {
      // Not valid UTF-8 this way.
    }
  }
  return new TextDecoder('windows-1252').decode(bytes)
}
