import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cloudBackupTargetDigest, type CloudBackupTarget } from './cloud-backup-proof.js';

const { vectors } = JSON.parse(
  readFileSync(new URL('../../../../contracts/cloud-backup/target-digest-v1-vectors.json', import.meta.url), 'utf8'),
) as { vectors: { name: string; target: CloudBackupTarget; sha256: string }[] };

describe('cloudBackupTargetDigest', () => {
  it.each(vectors)('matches the shared vector: $name', async ({ target, sha256 }) => {
    expect(Buffer.from(await cloudBackupTargetDigest(target)).toString('hex')).toBe(sha256);
  });

  it('gives every vector its own digest', () => {
    expect(new Set(vectors.map(({ sha256 }) => sha256)).size).toBe(vectors.length);
  });
});
