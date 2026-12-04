import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBlockedName, redact, REDACTED } from '../src/secrets.mjs';
import { snapshot, planFlatten, VirtualFolder } from '../src/plan.mjs';

// Fake keys assembled at runtime so this file never contains a key-shaped string.
const fake = {
  Anthropic: 'sk-' + 'ant-api03-' + 'A1b2C3d4'.repeat(4),
  OpenAI: 'sk-' + 'proj-' + 'Z9y8X7w6'.repeat(4),
  'AWS access key ID': 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
  GitHub: 'gh' + 'p_' + 'a'.repeat(36),
  Slack: 'xo' + 'xb-' + '123456789012-abcdefABCDEF',
  Google: 'AI' + 'za' + 'B'.repeat(35),
  Stripe: 'sk' + '_live_' + 'c'.repeat(24),
  'private key': '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIEow\n-----END ' + 'RSA PRIVATE KEY-----',
};

test('protected names: .env and anything ending in .key', () => {
  for (const name of ['.env', 'sub/.env', 'server.key', 'ID.KEY']) assert.equal(isBlockedName(name), true, name);
  for (const name of ['.env.example', 'env', 'keys.txt', 'notes.keynote']) assert.equal(isBlockedName(name), false, name);
});

test('every known key format is found and redacted', () => {
  for (const [type, key] of Object.entries(fake)) {
    const { text, types } = redact(`before ${key} after`);
    assert.deepEqual(types, [type], type);
    assert.equal(text, `before ${REDACTED} after`, type);
  }
});

test('ordinary text is not flagged', () => {
  const plain = 'Meeting notes: ask-anthony about the sk-1 task. Budget 2026. AKIA is a word.';
  assert.deepEqual(redact(plain).types, []);
});

async function folderWith(files) {
  const root = await mkdtemp(join(tmpdir(), 'organizer-secrets-'));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const { ops, state } = planFlatten(await snapshot(root));
  const folder = new VirtualFolder(root, state, ops);
  return { folder, scan: await folder.scan() };
}

test('scan flags key files and protected names; the agent never sees them raw', async () => {
  const { folder, scan } = await folderWith({
    '.env': 'ANTHROPIC_API_KEY=' + fake.Anthropic,
    'deploy/server.key': 'secret',
    'config.txt': 'x'.repeat(1010) + ' token ' + fake.GitHub, // key crosses the 1 KiB cut
    'notes.txt': 'shopping list',
  });
  assert.deepEqual(scan.blocked.sort(), ['.env', 'server.key']);
  assert.deepEqual(scan.confidential, [{ path: 'config.txt', types: ['GitHub'] }]);

  // Protected files are hidden and every tool rejects them.
  assert.deepEqual(folder.list('.').entries.map(e => e.name), ['config.txt', 'notes.txt']);
  await assert.rejects(folder.read('.env'), /protected/);
  assert.throws(() => folder.move('server.key', 'Docs/server.key'), /protected/);
  assert.throws(() => folder.mkdir('new.key'), /protected/);

  // The read is redacted before the 1 KiB cut, so no part of the key leaks.
  const read = await folder.read('config.txt');
  assert.equal(read.confidential, true);
  assert.ok(!read.text.includes('ghp_'), read.text.slice(-40));
  assert.ok(!read.text.includes('aaaa'));
});

test('confidential files only move through the approval tool', async () => {
  const { folder } = await folderWith({
    '.env': 'x', 'config.txt': 'key ' + fake.Stripe, 'other.txt': 'key ' + fake.Slack, 'notes.txt': 'hi',
  });
  folder.mkdir('Docs');
  assert.throws(() => folder.move('config.txt', 'Docs/config.txt'), /move_to_confidential/);
  assert.throws(() => folder.move('notes.txt', 'Confidential/notes.txt'), /move_to_confidential/);
  assert.throws(() => folder.mkdir('Confidential'), /reserved/);

  folder.moveToConfidential('config.txt');
  assert.ok(folder.dirs.has('Confidential'));
  assert.ok(folder.files.has('Confidential/config.txt'));

  // The person declined other.txt during the run, so only .env is proposed at the end.
  folder.declined.add('other.txt');
  assert.deepEqual(folder.pendingConfidential().map(p => p.path), ['.env']);
});
