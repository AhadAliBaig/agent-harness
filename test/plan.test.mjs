import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, readFile, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot, planFlatten, VirtualFolder } from '../src/plan.mjs';
import { applyPlan } from '../src/apply.mjs';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'organizer-test-'));
  const files = {
    'report.pdf': 'top report',
    'notes.txt': 'meeting notes',
    'work/report.pdf': 'nested report',
    'work/deep/report.pdf': 'deeper report',
    'work/deep/photo.jpg': 'jpg',
    'work/.DS_Store': 'finder',
    'Tool.app/Contents/Info.plist': 'bundle',
    '.DS_Store': 'root finder',
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await mkdir(join(root, 'empty'));
  return root;
}

async function tree(dir, prefix = '') {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = prefix + e.name;
    if (e.isDirectory() && !e.name.endsWith('.app')) out.push(p + '/', ...(await tree(join(dir, e.name), p + '/')));
    else out.push(p);
  }
  return out.sort();
}

test('flatten renames duplicates, keeps bundles whole, removes folders deepest first', async () => {
  const root = await fixture();
  const snap = await snapshot(root);
  const { ops, state } = planFlatten(snap);
  assert.deepEqual(ops, [
    { phase: 'flatten', op: 'delete', path: 'work/.DS_Store' },
    { phase: 'flatten', op: 'move', from: 'work/deep/photo.jpg', to: 'photo.jpg' },
    { phase: 'flatten', op: 'move', from: 'work/deep/report.pdf', to: 'report (1).pdf' },
    { phase: 'flatten', op: 'move', from: 'work/report.pdf', to: 'report (2).pdf' },
    { phase: 'flatten', op: 'rmdir', path: 'work/deep' },
    { phase: 'flatten', op: 'rmdir', path: 'work' },
    { phase: 'flatten', op: 'rmdir', path: 'empty' },
  ]);
  assert.deepEqual([...state.files.keys()].sort(),
    ['Tool.app', 'notes.txt', 'photo.jpg', 'report (1).pdf', 'report (2).pdf', 'report.pdf']);
});

test('preview never touches disk; apply produces the previewed tree', async () => {
  const root = await fixture();
  const before = await snapshot(root);
  const diskBefore = await tree(root);
  const { ops, state } = planFlatten(before);
  const folder = new VirtualFolder(root, state, ops);

  // What an agent might do.
  folder.mkdir('Documents');
  folder.mkdir('Images');
  folder.move('report.pdf', 'Documents/report.pdf');
  folder.move('report (1).pdf', 'Documents/report (1).pdf');
  folder.move('photo.jpg', 'Images/photo.jpg');
  assert.equal((await folder.read('notes.txt')).text, 'meeting notes');
  assert.equal((await folder.read('Images/photo.jpg')).text, 'jpg'); // reads from its original nested location
  assert.match((await folder.read('report (2).pdf')).note, /Could not read/); // not a real PDF
  assert.throws(() => folder.move('notes.txt', 'Documents/renamed.txt'), /same file name/);
  assert.throws(() => folder.move('notes.txt', '../notes.txt'), /relative path/);
  assert.throws(() => folder.rmdir('Documents'), /not empty/);
  const leftovers = folder.sweepLeftovers();
  assert.deepEqual(leftovers.sort(), ['Tool.app', 'notes.txt', 'report (2).pdf']);

  assert.deepEqual(await tree(root), diskBefore, 'disk unchanged after preview');

  const result = await applyPlan(root, before, ops);
  assert.equal(result.completed, true, JSON.stringify(result.log.find(l => !l.ok)));
  assert.deepEqual(await tree(root), [
    '.DS_Store', 'Documents/', 'Documents/report (1).pdf', 'Documents/report.pdf',
    'Images/', 'Images/photo.jpg', 'Other/', 'Other/Tool.app', 'Other/notes.txt', 'Other/report (2).pdf',
  ]);
  assert.equal(await readFile(join(root, 'Documents/report (1).pdf'), 'utf8'), 'deeper report');
  assert.equal(await readFile(join(root, 'Other/Tool.app/Contents/Info.plist'), 'utf8'), 'bundle');
});

test('apply refuses when the folder changed after the preview', async () => {
  const root = await fixture();
  const before = await snapshot(root);
  const { ops, state } = planFlatten(before);
  new VirtualFolder(root, state, ops).sweepLeftovers();
  await writeFile(join(root, 'new-download.zip'), 'x');
  await assert.rejects(applyPlan(root, before, ops), /changed since the preview/);
});

test('apply stops at the first failing step and reports it', async () => {
  const root = await fixture();
  const before = await snapshot(root);
  const ops = [{ op: 'mkdir', path: 'A' }, { op: 'move', from: 'notes.txt', to: 'report.pdf' }, { op: 'mkdir', path: 'B' }];
  const result = await applyPlan(root, before, ops);
  assert.equal(result.completed, false);
  assert.equal(result.done, 1);
  assert.match(result.log[1].error, /already exists/);
  assert.equal(await readFile(join(root, 'report.pdf'), 'utf8'), 'top report', 'existing file not overwritten');
});

test('symlinks are reported as unsupported', async () => {
  const root = await fixture();
  await symlink('/etc/hosts', join(root, 'work', 'link'));
  const snap = await snapshot(root);
  assert.deepEqual(snap.unsupported, ['work/link']);
});

test('read extracts text from PDF and Word files, capped at 1 KiB', async () => {
  const root = await mkdtemp(join(tmpdir(), 'organizer-test-'));
  const fixtures = new URL('./fixtures/', import.meta.url);
  for (const name of ['AMAX.pdf', 'Sample Resume.docx'])
    await writeFile(join(root, name), await readFile(new URL(name, fixtures)));
  await writeFile(join(root, 'big.txt'), 'x'.repeat(5000));
  await writeFile(join(root, 'blob.bin'), Buffer.from([1, 0, 2, 0]));
  const { ops, state } = planFlatten(await snapshot(root));
  const folder = new VirtualFolder(root, state, ops);

  assert.match((await folder.read('AMAX.pdf')).text, /Resume.*Software Developer Intern/);
  assert.match((await folder.read('Sample Resume.docx')).text, /Resume.*BSc Computer Science/);
  const big = await folder.read('big.txt');
  assert.equal(big.text.length, 1024);
  assert.equal(big.truncated, true);
  assert.equal((await folder.read('blob.bin')).binary, true);
});
