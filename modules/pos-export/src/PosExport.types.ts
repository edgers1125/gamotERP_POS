// JS API of the local `PosExport` Expo module (android/src/main/java/com/medsource/gamoterp/posexport/PosExportModule.kt).

export interface PosExportFinished {
  /** Bytes written to the file (header + manifest + every encrypted chunk). */
  bytes: number;
  /** SHA-256 (lowercase hex) of the whole file as written — recorded in the EXPORT journal entry. */
  sha256: string;
}

export interface PosExportNativeModule {
  /** Opens the system "save as" (Storage Access Framework ACTION_CREATE_DOCUMENT) so the user picks USB / SD card /
   * Downloads / Drive. Resolves the chosen document's content:// URI, or null when the user cancelled. */
  createDocument(fileName: string, mimeType: string): Promise<string | null>;
  /** Opens the chosen document and writes the GERPJX1 header (magic, version, iterations, salt, iv, chunk size and the
   * PLAINTEXT manifest JSON). Derives the key (PBKDF2-HMAC-SHA256 over the passphrase's UTF-8 bytes). Returns a writer
   * handle. The passphrase is never stored or logged. */
  beginEncryptedFile(uri: string, passphrase: string, manifestJson: string, iterations: number, chunkSize: number): Promise<string>;
  /** Appends UTF-8 text to the encrypted body (sealed in chunkSize pieces as it fills). */
  writeText(handle: string, text: string): Promise<void>;
  /** Seals the final chunk, flushes and closes the file. */
  finish(handle: string): Promise<PosExportFinished>;
  /** Closes the writer and deletes the partial document (best effort). Safe to call for an unknown handle. */
  abort(handle: string): Promise<void>;
  /** B6 storage check: bytes this app may still write on the volume holding its files (filesDir — the DB / journal). */
  freeBytes(): Promise<number>;
  /** B6 storage check: total size in bytes of that volume. */
  totalBytes(): Promise<number>;
}
