/**
 * UTF-8 size of one character, as a string iterator yields it. Plain arithmetic, because line folding
 * asks for every character: Node's Buffer is missing in a plain browser page, and an encoder call
 * each time takes many seconds for a large export with photos.
 */
export function utf8Size(character: string): number {
  const codePoint = character.codePointAt(0)!;
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint < 0x10000 ? 3 : 4;
}
