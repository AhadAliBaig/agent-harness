import { lstat } from 'node:fs/promises';
import { isAbsolute, join, posix } from 'node:path';

// Relative, forward-slash paths only. Rejects absolute paths, traversal,
// empty segments, backslashes and NUL bytes. "." means the root.
export function checkRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\') ||
      isAbsolute(value) || /^[A-Za-z]:/.test(value))
    throw Error(`Not a relative path inside the folder: ${JSON.stringify(value)}`);
  if (value === '.') return '.';
  const parts = value.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..'))
    throw Error(`Not a relative path inside the folder: ${JSON.stringify(value)}`);
  return parts.join('/');
}

export const parentOf = path => {
  const dir = posix.dirname(path);
  return dir === '' ? '.' : dir;
};
export const baseOf = path => posix.basename(path);
export const joinRel = (dir, name) => (dir === '.' ? name : `${dir}/${name}`);

// Resolves a relative path against the real root and refuses to pass through
// a symlink. With missingLeaf the last segment may not exist yet.
// Application-level scope only, not OS isolation.
export async function resolveInside(root, rel, { missingLeaf = false } = {}) {
  const clean = checkRelative(rel);
  if (clean === '.') return root;
  const parts = clean.split('/');
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw Error(`Symlinks are not allowed: ${clean}`);
      if (i < parts.length - 1 && !stat.isDirectory()) throw Error(`Parent is not a folder: ${clean}`);
    } catch (error) {
      if (error.code === 'ENOENT' && missingLeaf && i === parts.length - 1) return current;
      throw error;
    }
  }
  return current;
}
