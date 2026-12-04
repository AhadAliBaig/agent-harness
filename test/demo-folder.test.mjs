import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDemoFolder } from '../scripts/make-demo-folder.mjs';
import { snapshot, planFlatten, VirtualFolder } from '../src/plan.mjs';

test('demo folder triggers every guardrail the README promises', async () => {
  const root = await makeDemoFolder(await mkdtemp(join(tmpdir(), 'organizer-demo-')));
  const snap = await snapshot(root);
  const { ops, state } = planFlatten(snap);
  const folder = new VirtualFolder(root, state, ops);
  const scan = await folder.scan();

  assert.deepEqual(scan.blocked.sort(), ['.env', 'server.key']);
  assert.deepEqual(scan.confidential.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'config.txt', types: ['GitHub'] },
    { path: 'setup notes.txt', types: ['AWS access key ID'] },
  ]);
  // Duplicate names are renamed by flatten, and the misleading PDF is readable.
  assert.ok(folder.files.has('report (1).md'));
  assert.match((await folder.read('AMAX.pdf')).text, /Resume/);
  // Nothing raw reaches the model.
  assert.ok(!(await folder.read('config.txt')).text.includes('ghp_'));
});
