import { expect, it } from 'vitest';
import { utf8Size } from './utf8.js';

it('matches the encoder for every code point, lone surrogates included', () => {
  const encoder = new TextEncoder();
  const wrong: number[] = [];
  for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
    const character = String.fromCodePoint(codePoint);
    if (utf8Size(character) !== encoder.encode(character).length) wrong.push(codePoint);
  }
  expect(wrong).toEqual([]);
});
