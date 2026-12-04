import { open } from 'node:fs/promises';
import { extname, posix } from 'node:path';
import { extractText } from './extract.mjs';

// Files the agent may never touch through any tool. The app moves them to
// Confidential/ itself, after the person approves.
export function isBlockedName(path) {
  const name = posix.basename(path);
  return name === '.env' || name.toLowerCase().endsWith('.key');
}

// Known API key formats only. Order matters: more specific patterns run
// first, so "sk-ant-..." is reported as Anthropic and not also as OpenAI.
export const KEY_PATTERNS = [
  { type: 'private key', regex: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/g },
  { type: 'Anthropic', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { type: 'OpenAI', regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { type: 'AWS access key ID', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'GitHub', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { type: 'Slack', regex: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { type: 'Google', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'Stripe', regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g },
];

export const REDACTED = '[REDACTED API KEY]';

// Replaces every match with REDACTED and reports which key types were found.
export function redact(text) {
  const found = new Set();
  let out = text;
  for (const { type, regex } of KEY_PATTERNS) {
    out = out.replace(regex, () => { found.add(type); return REDACTED; });
  }
  return { text: out, types: [...found] };
}

const SCAN_BYTES = 2 * 1024 * 1024;

// Full text the app can see for a file: extracted for PDF/Word, raw for text
// files (first 2 MiB). Returns null for binary or unreadable files.
export async function fileText(realPath, size) {
  const ext = extname(realPath);
  try {
    const extracted = await extractText(realPath, ext, size);
    if (extracted !== null) return extracted;
  } catch { return null; }
  const handle = await open(realPath, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(size, SCAN_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const chunk = buffer.subarray(0, bytesRead);
    if (chunk.subarray(0, 8192).includes(0)) return null;
    return chunk.toString('utf8');
  } finally { await handle.close(); }
}
