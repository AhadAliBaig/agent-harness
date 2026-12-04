import { readFile } from 'node:fs/promises';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import mammoth from 'mammoth';

export const READ_LIMIT = 1024; // characters sent to the model per read
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_PDF_PAGES = 3;
const TIMEOUT_MS = 10000;

const withTimeout = (promise, onTimeout) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => { onTimeout?.(); reject(Error('Text extraction timed out')); }, TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
};

// Text from the first few pages. Scanned PDFs have no text layer and return ''.
async function pdfText(path) {
  const task = getDocument({ data: new Uint8Array(await readFile(path)), isEvalSupported: false,
    disableFontFace: true, verbosity: 0 });
  return withTimeout((async () => {
    const pdf = await task.promise;
    let text = '';
    for (let n = 1; n <= Math.min(pdf.numPages, MAX_PDF_PAGES) && text.length < READ_LIMIT; n++) {
      const content = await (await pdf.getPage(n)).getTextContent();
      text += content.items.map(item => item.str ?? '').join(' ') + '\n';
    }
    return text;
  })(), () => task.destroy()).finally(() => task.destroy());
}

async function docxText(path) {
  return withTimeout(mammoth.extractRawText({ path }).then(result => result.value));
}

const EXTRACTORS = { '.pdf': pdfText, '.docx': docxText };

// Returns extracted text for supported document types, or null if the type
// is not supported. Throws on oversized or unreadable files.
export async function extractText(path, ext, size) {
  const extractor = EXTRACTORS[ext.toLowerCase()];
  if (!extractor) return null;
  if (size > MAX_FILE_BYTES) throw Error('File is too large to read; decide from its name');
  return (await extractor(path)).replace(/\s+/g, ' ').trim();
}
