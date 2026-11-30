import assert from 'node:assert/strict';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

it('keeps Desktop services and renderer adapters out of the browser dashboard', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile);
  assert.equal(config.error, undefined);
  const { options, fileNames, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  assert.deepEqual(errors, []);
  const program = ts.createProgram(fileNames.filter(file => !/\.test\.[cm]?[jt]sx?$/.test(file)), options);
  const desktop = resolve(root, '../../apps/desktop');
  const sharedAppearance = join(desktop, 'src', 'shared', 'appearance.ts');
  const violations = [];
  for (const source of program.getSourceFiles()) {
    const file = resolve(source.fileName);
    if (file.startsWith(desktop + sep) && file !== sharedAppearance) {
      violations.push(relative(dirname(desktop), file));
    }
  }
  assert.deepEqual(violations.sort(), [], 'Only the shared appearance definitions may enter the browser program from Desktop.');
});
