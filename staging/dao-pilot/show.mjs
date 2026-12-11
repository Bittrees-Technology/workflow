import { readFile } from 'node:fs/promises';
import { formatPilotReadout, projectPilotReadout } from './readout.mjs';

const [file, asOf = new Date().toISOString(), ...extra] = process.argv.slice(2);
try {
  if (!file || extra.length) throw new Error('Usage: node staging/dao-pilot/show.mjs FIXTURE.json [AS_OF_UTC]');
  const snapshot = JSON.parse(await readFile(file, 'utf8'));
  console.log(formatPilotReadout(projectPilotReadout(snapshot, asOf)));
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid fixture JSON.' : error.message);
  process.exitCode = 1;
}
