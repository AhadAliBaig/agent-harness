import { lstat, readdir, open } from 'node:fs/promises';
import { join, extname, posix } from 'node:path';
import { checkRelative, parentOf, baseOf, joinRel, resolveInside } from './paths.mjs';
import { extractText, READ_LIMIT } from './extract.mjs';

// macOS packages look like folders but are single items to the user.
// Flattening one would break it, so they are moved whole.
const BUNDLE_EXTENSIONS = new Set(['.app', '.bundle', '.framework', '.plugin', '.kext', '.rtfd',
  '.pages', '.numbers', '.key', '.photoslibrary', '.xcodeproj', '.xcworkspace', '.playground']);
const isBundle = name => BUNDLE_EXTENSIONS.has(extname(name).toLowerCase());

// Finder metadata. Inside subfolders it is deleted so they can be removed;
// the root copy is left alone and hidden from the agent.
const DS_STORE = '.DS_Store';

// Walks the real folder. Returns items (regular files and bundles), folders
// and anything that cannot be handled safely (symlinks, sockets, etc).
export async function snapshot(root) {
  const items = [], dirs = [], unsupported = [];
  async function walk(rel) {
    const entries = await readdir(rel === '.' ? root : join(root, rel), { withFileTypes: true });
    for (const entry of entries) {
      const path = joinRel(rel, entry.name);
      const stat = await lstat(join(root, path));
      if (stat.isSymbolicLink()) unsupported.push(path);
      else if (stat.isDirectory() && isBundle(entry.name))
        items.push({ path, kind: 'bundle', size: 0, mtimeMs: stat.mtimeMs });
      else if (stat.isDirectory()) { dirs.push(path); await walk(path); }
      else if (stat.isFile()) items.push({ path, kind: 'file', size: stat.size, mtimeMs: stat.mtimeMs });
      else unsupported.push(path);
    }
  }
  await walk('.');
  items.sort((a, b) => a.path.localeCompare(b.path));
  dirs.sort();
  return { items, dirs, unsupported };
}

// "report.pdf" -> "report (1).pdf". Bundles keep their extension too.
function uniqueName(name, taken) {
  if (!taken.has(name.toLowerCase())) return name;
  const ext = extname(name);
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
  for (let n = 1; ; n++) {
    const candidate = ext && ext !== name ? `${stem} (${n})${ext}` : `${name} (${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// Builds the flatten operations and the virtual folder state after them.
// Name checks are case-insensitive because macOS volumes usually are.
export function planFlatten(snap) {
  const ops = [];
  const taken = new Set();
  for (const item of snap.items) if (!item.path.includes('/')) taken.add(item.path.toLowerCase());
  for (const dir of snap.dirs) if (!dir.includes('/')) taken.add(dir.toLowerCase());

  const files = new Map(); // virtual path -> { source, kind, size }
  for (const item of snap.items) {
    if (!item.path.includes('/')) {
      if (item.path !== DS_STORE) files.set(item.path, { source: item.path, kind: item.kind, size: item.size });
      continue;
    }
    if (baseOf(item.path) === DS_STORE) {
      ops.push({ phase: 'flatten', op: 'delete', path: item.path });
      continue;
    }
    const name = uniqueName(baseOf(item.path), taken);
    taken.add(name.toLowerCase());
    ops.push({ phase: 'flatten', op: 'move', from: item.path, to: name });
    files.set(name, { source: item.path, kind: item.kind, size: item.size });
  }
  // Deepest folders first so each one is empty when removed.
  const byDepth = [...snap.dirs].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
  for (const dir of byDepth) ops.push({ phase: 'flatten', op: 'rmdir', path: dir });
  return { ops, state: { files, dirs: new Set() } };
}

// The agent's tools act on this in-memory copy. Reads go to the real file at
// its original location; nothing on disk is changed.
export class VirtualFolder {
  constructor(root, state, ops) {
    this.root = root;
    this.files = state.files;
    this.dirs = state.dirs;
    this.ops = ops;
  }

  isDir(path) { return path === '.' || this.dirs.has(path); }
  exists(path) {
    const lower = path.toLowerCase();
    for (const p of this.files.keys()) if (p.toLowerCase() === lower) return true;
    for (const p of this.dirs) if (p.toLowerCase() === lower) return true;
    return false;
  }

  list(path, offset = 0, limit = 200) {
    const dir = checkRelative(path);
    if (!this.isDir(dir)) throw Error(`Not a folder: ${dir}`);
    const entries = [];
    for (const d of this.dirs) if (parentOf(d) === dir) entries.push({ name: baseOf(d), type: 'folder' });
    for (const [p, info] of this.files)
      if (parentOf(p) === dir) entries.push({ name: baseOf(p), type: info.kind === 'bundle' ? 'app or package' : 'file', size: info.size });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return { path: dir, total: entries.length, offset, entries: entries.slice(offset, offset + limit) };
  }

  // Returns the first 1 KiB of text. PDFs and .docx files have their text
  // extracted first; other binary files are reported as binary.
  async read(path) {
    const clean = checkRelative(path);
    const info = this.files.get(clean);
    if (!info) throw Error(`No such file: ${clean}`);
    if (info.kind === 'bundle') return { path: clean, note: 'This is an app or package; decide from its name.' };
    const real = await resolveInside(this.root, info.source);
    let extracted;
    try { extracted = await extractText(real, extname(clean), info.size); }
    catch { return { path: clean, size: info.size, note: 'Could not read this document; decide from its name.' }; }
    if (extracted !== null) {
      if (!extracted) return { path: clean, size: info.size, note: 'No text found (possibly a scanned document); decide from its name.' };
      return { path: clean, size: info.size, truncated: extracted.length > READ_LIMIT, text: extracted.slice(0, READ_LIMIT) };
    }
    const handle = await open(real, 'r');
    try {
      const buffer = Buffer.alloc(READ_LIMIT);
      const { bytesRead } = await handle.read(buffer, 0, READ_LIMIT, 0);
      const chunk = buffer.subarray(0, bytesRead);
      if (chunk.includes(0)) return { path: clean, binary: true, size: info.size };
      return { path: clean, size: info.size, truncated: info.size > bytesRead, text: chunk.toString('utf8') };
    } finally { await handle.close(); }
  }

  mkdir(path) {
    const clean = checkRelative(path);
    if (clean === '.') throw Error('The folder itself already exists');
    if (!this.isDir(parentOf(clean))) throw Error(`Parent folder does not exist: ${parentOf(clean)}`);
    if (this.exists(clean)) throw Error(`Already exists: ${clean}`);
    this.dirs.add(clean);
    this.ops.push({ phase: 'organize', op: 'mkdir', path: clean });
    return { created: clean };
  }

  rmdir(path) {
    const clean = checkRelative(path);
    if (!this.dirs.has(clean)) throw Error(`No such folder: ${clean}`);
    if (this.list(clean).total) throw Error(`Folder is not empty: ${clean}`);
    this.dirs.delete(clean);
    this.ops.push({ phase: 'organize', op: 'rmdir', path: clean });
    return { removed: clean };
  }

  move(from, to, phase = 'organize') {
    const src = checkRelative(from), dst = checkRelative(to);
    const info = this.files.get(src);
    if (!info) throw Error(`No such file: ${src}`);
    if (baseOf(src) !== baseOf(dst)) throw Error('Moves must keep the same file name');
    if (!this.isDir(parentOf(dst))) throw Error(`Destination folder does not exist: ${parentOf(dst)}`);
    if (this.exists(dst)) throw Error(`Destination already exists: ${dst}`);
    this.files.delete(src);
    this.files.set(dst, info);
    this.ops.push({ phase, op: 'move', from: src, to: dst });
    return { moved: { from: src, to: dst } };
  }

  // Anything the agent left at the root goes into "Other".
  sweepLeftovers() {
    const leftovers = [...this.files.keys()].filter(p => !p.includes('/'));
    if (!leftovers.length) return [];
    let other = 'Other';
    if (!this.dirs.has(other)) {
      for (let n = 1; this.exists(other); n++) other = `Other (${n})`;
      this.dirs.add(other);
      this.ops.push({ phase: 'leftover', op: 'mkdir', path: other });
    }
    for (const p of leftovers) this.move(p, posix.join(other, p), 'leftover');
    return leftovers;
  }

  tree() {
    return {
      dirs: [...this.dirs].sort(),
      files: [...this.files.keys()].sort(),
    };
  }
}
