// Office tool for B7 "Export journal" files (*.gerpjx, docs/claude/bir-readings.md "Journal export"): prints the
// plaintext manifest, decrypts the body with the passphrase, verifies the hash chain against the manifest and
// (optionally) writes the decrypted JSON out.
//
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/journal-export-decrypt.ts <file.gerpjx> [--out decrypted.json] [--manifest-only]
//
// The passphrase is read from the environment variable GERPJX_PASSPHRASE, else typed on the terminal (visible while
// typing — prefer the variable on a shared screen). Exit code 0 = decrypted and the chain verified; 1 = any problem.
import { verifyExportDocument, type ExportManifest } from '../src/bir/journalExport';
import type { JournalEntry } from '../src/bir/journal';
import { decryptExport, parseHeader } from './journalExportFormat';

declare const require: (id: string) => unknown;
declare const process: {
  exitCode?: number;
  argv: string[];
  env: Record<string, string | undefined>;
  stdin: unknown;
  stdout: unknown;
};
const { readFileSync, writeFileSync } = require('node:fs') as {
  readFileSync(path: string): Uint8Array;
  writeFileSync(path: string, data: string, encoding: string): void;
};
const { createInterface } = require('node:readline') as {
  createInterface(o: { input: unknown; output: unknown; terminal: boolean }): { question(q: string, cb: (answer: string) => void): void; close(): void };
};

async function askPassphrase(): Promise<string> {
  const fromEnv = process.env.GERPJX_PASSPHRASE;
  if (fromEnv) return fromEnv;
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    rl.question('Passphrase: ', (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 ? args[outIdx + 1] : undefined;
  if (!file) {
    console.log('Usage: journal-export-decrypt.ts <file.gerpjx> [--out decrypted.json] [--manifest-only]');
    return 1;
  }
  const bytes = new Uint8Array(readFileSync(file));
  const header = parseHeader(bytes);
  console.log(`Format GERPJX${header.version}, PBKDF2 iterations ${header.iterations}, chunk ${header.chunkSize} bytes`);
  console.log('Manifest (plaintext):');
  console.log(JSON.stringify(JSON.parse(header.manifestJson), null, 2));
  if (args.includes('--manifest-only')) return 0;

  const passphrase = await askPassphrase();
  const { plaintext } = decryptExport(bytes, passphrase);
  const doc = JSON.parse(plaintext) as { manifest: ExportManifest; journal: JournalEntry[]; readings: unknown[]; unsynced: { outbox: unknown[]; readings: unknown[] } };
  if (JSON.stringify(doc.manifest) !== JSON.stringify(JSON.parse(header.manifestJson))) {
    console.log('PROBLEM: the encrypted manifest differs from the plaintext one.');
    return 1;
  }
  const v = verifyExportDocument(doc);
  console.log(
    `Decrypted: ${doc.journal.length} journal entries, ${doc.readings.length} readings, ${doc.unsynced.outbox.length} unsynced ops, ${doc.unsynced.readings.length} unsynced reading ops.`,
  );
  if (v.ok) console.log(`Hash chain OK (${v.checked} entries, #${doc.manifest.journal.first_seq ?? '-'} … #${doc.manifest.journal.last_seq ?? '-'}).`);
  else for (const p of v.problems) console.log(`PROBLEM: ${p}`);
  if (out) {
    writeFileSync(out, JSON.stringify(doc, null, 2), 'utf8');
    console.log(`Decrypted JSON written to ${out}`);
  }
  return v.ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.log(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
