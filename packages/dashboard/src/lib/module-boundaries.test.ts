import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

it('shares renderer implementations even when their import paths differ', () => {
  const dashboard = fileURLToPath(new URL('../', import.meta.url));
  const renderer = resolve(dashboard, '../../../apps/desktop/src/renderer');
  assert.ok(existsSync(join(renderer, 'main.tsx')));
  // TanStack discovers each host's routes. Settings and ThemeToggle bind host events and theme.
  const hostEntries = new Set([
    'routes/__root.tsx', 'routes/dashboard.tsx', 'routes/settings.tsx',
    'routes/achievements.tsx', 'routes/performance.tsx', 'routes/pricing.tsx', 'routes/sessions.tsx',
    'pages/SettingsPage.tsx', 'components/ThemeToggle.tsx',
  ]);
  const printer = ts.createPrinter({ removeComments: true }, {
    substituteNode(_hint, node) {
      if (ts.isStringLiteral(node) && node.parent && ts.isImportDeclaration(node.parent) &&
          node.parent.moduleSpecifier === node) return ts.factory.createStringLiteral('<module>');
      return node;
    },
  });
  function implementation(file: string) {
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (file.endsWith('.css')) return text;
    return printer.printFile(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  }
  const copies = [];
  for (const name of readdirSync(dashboard, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(tsx?|css)$/.test(name)) continue;
    const local = join(renderer, name);
    const key = name.split(sep).join('/');
    if (!existsSync(local) || hostEntries.has(key)) continue;
    if (implementation(local) === implementation(join(dashboard, name))) copies.push(key);
  }
  assert.deepEqual(copies.sort(), [], 'Import the shared implementation or document its host-specific contract.');
});
