// Run one in-memory lab at a time. The optional history stays on disk
// outside Git and only aggregate counts are included in the output.
import { readFileSync } from 'node:fs';
import { operations } from './operations.mjs';
import { payments, sensitivity } from './payments.mjs';
import { analytics } from './ga4.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--history' || !args[1])) {
  throw new Error('Usage: node scripts/phase3/run.mjs [--history <private-aggregate-file.json>]');
}
function study(file) {
  const source = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let parsed;
  try { parsed = JSON.parse(source); }
  catch { throw new Error('History must be a JSON file'); }
  return sensitivity(parsed);
}
const history = args.length ? { sensitivity: study(args[1]) } : {};
const result = { offline: true, operations: await operations(), payments: await payments(), analytics: await analytics(), ...history };
console.log(JSON.stringify(result, null, 2));
