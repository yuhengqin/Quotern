import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { transformSync } from 'esbuild';

const source = readFileSync(join(__dirname, '../../src/main/worker-process.ts'), 'utf8');
const code = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node22' }).code;

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`worker log roles and process titles on ${platform}`, () => {
    for (const role of ['sync-worker', 'session-analysis']) {
      const titles: string[] = [];
      const roles: string[] = [];
      const target = { platform, set title(value: string) { titles.push(value); } };
      const deps = {
        'quotern-core': { setWorkerLogRole: (value: string) => roles.push(value) },
        './native-crash-signals': { restoreNativeTrapHandler() {} },
      };
      const module = { exports: {} as { initializeWorkerProcess(role: string): void } };
      new Function('require', 'module', 'process', code)((id: keyof typeof deps) => deps[id], module, target);
      module.exports.initializeWorkerProcess(role);
      assert.deepEqual(roles, [role]);
      assert.deepEqual(titles, platform === 'darwin' ? [] : ['tud-' + role]);
    }
  });
}
