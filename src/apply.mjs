import { lstat, mkdir, rmdir, rename, link, unlink } from 'node:fs/promises';
import { snapshot } from './plan.mjs';
import { resolveInside } from './paths.mjs';

const exists = async path => {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};

// The folder must look exactly like it did at preview time, or the plan is stale.
export async function checkUnchanged(root, before) {
  const now = await snapshot(root);
  const key = s => JSON.stringify({
    items: s.items.map(i => [i.path, i.kind, i.size, i.mtimeMs]),
    dirs: s.dirs, unsupported: s.unsupported,
  });
  if (key(now) !== key(before)) throw Error('The folder changed since the preview. Run the preview again.');
}

// Replays the previewed operations on the real folder, one at a time.
// Stops at the first failure and reports how far it got.
export async function applyPlan(root, before, ops) {
  await checkUnchanged(root, before);
  const log = [];
  for (let i = 0; i < ops.length; i++) {
    const step = ops[i];
    try {
      if (step.op === 'move') {
        const source = await resolveInside(root, step.from);
        const destination = await resolveInside(root, step.to, { missingLeaf: true });
        if (await exists(destination)) throw Error(`Destination already exists: ${step.to}`);
        const stat = await lstat(source);
        if (stat.isFile()) {
          // link refuses to overwrite, so an existing file is never replaced.
          await link(source, destination);
          await unlink(source);
        } else if (stat.isDirectory()) {
          await rename(source, destination); // bundles only; destination checked above
        } else throw Error(`Not a file: ${step.from}`);
      } else if (step.op === 'mkdir') {
        await mkdir(await resolveInside(root, step.path, { missingLeaf: true }));
      } else if (step.op === 'rmdir') {
        await rmdir(await resolveInside(root, step.path)); // fails if not empty
      } else if (step.op === 'delete') {
        const target = await resolveInside(root, step.path);
        if (!target.endsWith('/.DS_Store') || !(await lstat(target)).isFile())
          throw Error(`Refusing to delete: ${step.path}`);
        await unlink(target);
      } else throw Error(`Unknown operation: ${step.op}`);
      log.push({ index: i, ...step, ok: true });
    } catch (error) {
      log.push({ index: i, ...step, ok: false, error: error.message });
      return { completed: false, done: i, total: ops.length, log };
    }
  }
  return { completed: true, done: ops.length, total: ops.length, log };
}
