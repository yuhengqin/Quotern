import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Public Tauri updater 2.14.1 offline test vector, for the literal payload "test".
export const publicKey = Buffer.from([
  'untrusted comment: minisign public key: A49EF4746FA6E6D7',
  'RWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe',
].join('\n')).toString('base64');
export const signature = Buffer.from([
  'untrusted comment: signature from tauri secret key',
  'RUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=',
  'trusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0',
  'DDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==',
].join('\n')).toString('base64');

export async function writeMacUpdater(dir, version) {
  for (const arch of ['x64', 'arm64']) {
    const file = join(dir, `Quotern-${version}-mac-${arch}.app.tar.gz`);
    await writeFile(file, 'test');
    await writeFile(`${file}.sig`, signature);
  }
}
