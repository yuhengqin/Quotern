import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

// Inspect the JS consumed by Node so erased type imports do not create edges.
test('Core modules have no cycles through eager local ESM imports or re-exports', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const modules = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(name => /\.(?:m?js)$/.test(name))
    .map(name => resolve(root, name));
  assert.ok(modules.includes(join(root, 'index.js')), 'compile Core tests before checking imports');
  const graph = new Map<string, string[]>();
  for (const file of modules) {
    const syntax = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    const dependencies: string[] = [];
    for (const statement of syntax.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      const id = specifier.text;
      if (id.startsWith('.') && !id.endsWith('.json')) dependencies.push(resolve(dirname(file), id));
    }
    graph.set(file, dependencies);
  }
  const done = new Set<string>();
  const visiting = new Set<string>();
  const cycles: string[] = [];
  function visit(file: string) {
    if (visiting.has(file)) {
      const chain = [...visiting];
      cycles.push([...chain.slice(chain.indexOf(file)), file].map(path => relative(root, path)).join(' -> '));
      return;
    }
    if (done.has(file)) return;
    visiting.add(file);
    const dependencies = graph.get(file);
    assert.ok(dependencies, `Missing compiled local module: ${file}`);
    for (const dependency of dependencies) visit(dependency);
    visiting.delete(file);
    done.add(file);
  }
  for (const file of modules) visit(file);
  assert.deepEqual(cycles, []);
});
