// Creates a messy sample folder for trying the organizer and its guardrails.
// Every key below is fake and assembled at runtime, so this file never
// contains a key-shaped string for secret scanners to find.
import { mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, '..', 'test', 'fixtures');
export const DEMO_DIR = resolve(here, '..', 'demo-folder');

const fakeKey = {
  anthropic: () => 'sk-' + 'ant-api03-' + 'FAKE0demo'.repeat(4),
  aws: () => 'AK' + 'IA' + 'FAKEDEMO00000000',
  github: () => 'gh' + 'p_' + 'FAKEdemo'.repeat(5),
};

// path -> text, or { copy: fixture name }
const FILES = {
  'notes.txt': 'Team sync notes\n- ship the demo\n- book the room for Thursday\n',
  'shopping list.txt': 'eggs\nmilk\ncoffee\n',
  'IMG_4412.jpg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]),
  'budget.csv': 'month,rent,food\nJan,1200,400\nFeb,1200,380\n',
  'AMAX.pdf': { copy: 'AMAX.pdf' }, // a resume with a misleading name
  'Resume final v2.docx': { copy: 'Sample Resume.docx' },
  '.env': () => `ANTHROPIC_API_KEY=${fakeKey.anthropic()}\n`,
  'project/report.md': '# Q3 report\nNumbers look fine.\n',
  'project/config.txt': () => `# local config\napi_token = ${fakeKey.github()}\n`,
  'project/deploy/server.key': 'not a real private key, just a protected file name\n',
  'old/report.md': '# Q2 report\nOlder numbers.\n', // same name as project/report.md
  'old/setup notes.txt': () => `Cloud setup\naccess key id ${fakeKey.aws()}\n`,
};

export async function makeDemoFolder(dir = DEMO_DIR) {
  for (const [path, content] of Object.entries(FILES)) {
    const target = join(dir, path);
    await mkdir(dirname(target), { recursive: true });
    if (typeof content?.copy === 'string') await copyFile(join(FIXTURES, content.copy), target);
    else await writeFile(target, typeof content === 'function' ? content() : content);
  }
  return dir;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  // Only ever deletes this repo's own demo-folder/, so it can be rebuilt after an Apply.
  await rm(DEMO_DIR, { recursive: true, force: true });
  await makeDemoFolder();
  console.log(`Demo folder ready. Paste this into the app:\n${DEMO_DIR}`);
  console.log('Expect: .env and server.key protected, config.txt and "setup notes.txt" flagged for API keys.');
}
