import { extname } from 'node:path';
import { extractText as extractPdfText } from 'unpdf';
import { ExtractionError, UnsupportedFileTypeError } from './errors.js';

export { ExtractionError, UnsupportedFileTypeError } from './errors.js';

export type ExtractKind = 'text' | 'pdf' | 'docx';

export interface ExtractResult {
  /** The extracted text, capped at {@link MAX_OUTPUT_CHARS}. */
  text: string;
  kind: ExtractKind;
  /** Present only when the text was longer than the cap: the original,
   * pre-truncation character count. */
  truncatedFrom?: number;
}

export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt',
  'md',
  'csv',
  'json',
  'log',
]);

export const MAX_OUTPUT_CHARS = 200_000;

function extensionOf(filename: string): string {
  return extname(filename).replace(/^\./, '').toLowerCase();
}

function capText(text: string, kind: ExtractKind): ExtractResult {
  if (text.length > MAX_OUTPUT_CHARS) {
    return { text: text.slice(0, MAX_OUTPUT_CHARS), kind, truncatedFrom: text.length };
  }
  return { text, kind };
}

/**
 * @param filename Used ONLY to pick the parser by extension; never opened.
 * @throws {UnsupportedFileTypeError} for any extension we do not handle, or a missing extension.
 * @throws {ExtractionError} when a supported file cannot be parsed.
 */
export async function extractText(
  bytes: Uint8Array | Buffer,
  filename: string,
): Promise<ExtractResult> {
  const ext = extensionOf(filename);

  if (TEXT_EXTENSIONS.has(ext)) {
    let text: string;
    try {
      // `fatal: true` so invalid UTF-8 is a clear error, not silent mojibake.
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (cause) {
      throw new ExtractionError(
        `Could not decode ${filename} as UTF-8 text.`,
        filename,
        { cause },
      );
    }
    return capText(text, 'text');
  }

  if (ext === 'pdf') {
    let text: string;
    try {
      // unpdf accepts a Uint8Array and never touches the network or disk for a
      // buffer input. mergePages:true returns one string across all pages.
      const result = await extractPdfText(new Uint8Array(bytes), { mergePages: true });
      text = result.text;
    } catch (cause) {
      throw new ExtractionError(
        `Could not read ${filename} as a PDF. The file may be corrupt or password-protected.`,
        filename,
        { cause },
      );
    }
    return capText(text, 'pdf');
  }

  if (ext === 'docx') {
    throw new UnsupportedFileTypeError(
      ext,
      filename,
      'Word (.docx) extraction is not supported yet; paste the text or save as PDF.',
    );
  }

  throw new UnsupportedFileTypeError(ext, filename);
}
