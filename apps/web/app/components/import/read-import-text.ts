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

/** The bytes of each content line together with its folded continuation lines and line ends. */
function logicalLines(bytes: Uint8Array): Uint8Array[] {
  const lines: Uint8Array[] = []
  let start = 0
  for (let end = bytes.indexOf(0x0a) + 1; end > 0; end = bytes.indexOf(0x0a, end) + 1) {
    if (bytes[end] === 0x20 || bytes[end] === 0x09) continue
    lines.push(bytes.subarray(start, end))
    start = end
  }
  lines.push(bytes.subarray(start))
  return lines
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** The largest import file, in MB. The app's own export of a long-used calendar can be over 10 MB. */
export const MAX_IMPORT_FILE_MB = 50

/**
 * An import file's text: UTF-8, except lines that are not valid UTF-8, which are read as
 * Windows-1252 (older Outlook files). Judged line by line because merged files mix both.
 */
export async function readImportText(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  return decodeUtf8(bytes) ?? logicalLines(bytes)
    .map((line) => decodeUtf8(line) ?? decodeUtf8(joinSplitCharacters(line)) ?? new TextDecoder('windows-1252').decode(line))
    .join('')
}
