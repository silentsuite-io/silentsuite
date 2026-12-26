/** Where backups go, exactly as posted to the server. */
export type CloudBackupTarget =
  /** `username` is empty for a folder link, which has only a password. */
  | { kind: 'webdav'; url: string; username: string; password: string; nextcloud: boolean }
  | { kind: 'gdrive'; code: string; codeVerifier: string };

/**
 * SHA-256 over the target's fields in a fixed order, each as UTF-8 preceded by its
 * length as 4 bytes big-endian. The lengths keep text from moving between fields
 * unnoticed. Strings are hashed as posted (no trimming, address rewriting or Unicode
 * normalisation), because the server hashes the target it receives.
 * Shared vectors: contracts/cloud-backup/target-digest-v1-vectors.json.
 */
export async function cloudBackupTargetDigest(target: CloudBackupTarget): Promise<Uint8Array> {
  const fields = target.kind === 'webdav'
    ? [target.kind, target.url, target.username, target.password, target.nextcloud ? '1' : '0']
    : [target.kind, target.code, target.codeVerifier];
  const encoded = fields.map((field) => new TextEncoder().encode(field));
  const input = new Uint8Array(encoded.reduce((size, bytes) => size + 4 + bytes.length, 0));
  const view = new DataView(input.buffer);
  let offset = 0;
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.length);
    input.set(bytes, offset + 4);
    offset += 4 + bytes.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input));
}
