/**
 * The invoice's embedded fonts: PDF/A-3 forbids the standard 14 (AC-693).
 *
 * Liberation Sans has Helvetica's letter widths, which the layout in
 * `pdfDrawer.ts` was measured with. Source and license: `fonts/README.md`.
 *
 * Read when the module loads, so an image built without the files refuses
 * to boot instead of failing the first issuance.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as fontkit from 'fontkit';
import type { PDFDocument, PDFFont } from '@cantoo/pdf-lib';

const FONT_DIR = path.join(import.meta.dirname, 'fonts');
const REGULAR = readFileSync(path.join(FONT_DIR, 'LiberationSans-Regular.ttf'));
const BOLD = readFileSync(path.join(FONT_DIR, 'LiberationSans-Bold.ttf'));
const ITALIC = readFileSync(path.join(FONT_DIR, 'LiberationSans-Italic.ttf'));

export interface InvoiceFonts {
  regular: PDFFont;
  bold: PDFFont;
  italic: PDFFont;
}

/**
 * Reduced on save to the characters the document draws. Positioning is off:
 * pdf-lib ignores the result, and computing it took nearly half the drawing time.
 */
const EMBED_OPTIONS = { subset: true, features: { kern: false, mark: false, mkmk: false } };

export async function embedInvoiceFonts(doc: PDFDocument): Promise<InvoiceFonts> {
  doc.registerFontkit(fontkit);
  return {
    regular: await doc.embedFont(REGULAR, EMBED_OPTIONS),
    bold: await doc.embedFont(BOLD, EMBED_OPTIONS),
    italic: await doc.embedFont(ITALIC, EMBED_OPTIONS),
  };
}

/**
 * `value` with every character the fonts lack replaced, in all its strings:
 * drawing one would reference the `.notdef` glyph, which PDF/A-3 forbids.
 * The three files cover the same characters. Invisible characters, such as a
 * pasted soft hyphen, are dropped: fontkit would draw them as a space.
 */
export function toPrintable<T>(value: T, { regular }: InvoiceFonts): T {
  const covered = new Set(regular.getCharacterSet());
  const printable = (text: string) =>
    Array.from(text.replace(/\p{Default_Ignorable_Code_Point}/gu, ''), (char) => {
      if (covered.has(char.codePointAt(0)!)) return char;
      return /\s/.test(char) ? ' ' : '?';
    }).join('');
  return JSON.parse(JSON.stringify(value), (_key, field: unknown) =>
    typeof field === 'string' ? printable(field) : field,
  ) as T;
}
