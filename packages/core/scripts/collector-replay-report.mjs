import { replayCatalog, replayResults } from '../dist-test/test/fixtures/replay-catalog.js';

// Secondary reporter for the full suite. A skipped or renamed case cannot make the matrix green.
export default async function* report(stream) {
  const results = replayResults();
  for await (const { type, data } of stream) {
    if (type === 'test:pass') results.pass(data);
  }
  const missing = results.missing();
  if (missing.length) {
    process.exitCode = 1;
    for (const { source, file, name } of missing) yield `采集回放未通过  ${source}  ${file}.test.ts  ${name}\n`;
  } else {
    yield `采集回放通过  ${Object.keys(replayCatalog).length} 个来源  ${Object.values(replayCatalog).flat().length} 个用例\n`;
  }
}
