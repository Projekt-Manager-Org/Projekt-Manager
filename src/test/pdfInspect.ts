/**
 * Reads what a rendered PDF draws: the image XObjects it embeds and its
 * decompressed content streams.
 */

/**
 * Count image XObjects across the document's pages. An embedded image
 * lands as a `PDFRawStream` whose `/Subtype` lives on the stream's dict,
 * not on the stream object itself.
 */
export async function countEmbeddedImages(pdfBytes: Uint8Array): Promise<number> {
  const { PDFDocument, PDFName, PDFDict, PDFRawStream } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.load(pdfBytes);
  let images = 0;
  for (const page of doc.getPages()) {
    const xObjects = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    if (!xObjects) continue;
    for (const key of xObjects.keys()) {
      const entry = xObjects.lookup(key);
      if (
        entry instanceof PDFRawStream &&
        entry.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')
      ) {
        images += 1;
      }
    }
  }
  return images;
}

/**
 * Concatenated, decompressed page content streams. pdf-lib Flate-encodes
 * them on save, so the drawing operators — including the `r g b rg` fill
 * colour the table rules are painted with — are not greppable in the raw
 * file bytes.
 */
export async function contentStreamText(pdfBytes: Uint8Array): Promise<string> {
  const { PDFDocument, PDFName, PDFRawStream, PDFArray } = await import('@cantoo/pdf-lib');
  const { inflateSync } = await import('node:zlib');
  const doc = await PDFDocument.load(pdfBytes);
  const chunks: string[] = [];
  for (const page of doc.getPages()) {
    const ctx = page.node.context;
    const resolved = ctx.lookup(page.node.get(PDFName.of('Contents')));
    const streams =
      resolved instanceof PDFArray ? resolved.asArray().map((r) => ctx.lookup(r)) : [resolved];
    for (const stream of streams) {
      if (!(stream instanceof PDFRawStream)) continue;
      const raw = Buffer.from(stream.contents);
      const filter = stream.dict.get(PDFName.of('Filter'))?.toString() ?? '';
      chunks.push(
        filter.includes('Flate') ? inflateSync(raw).toString('latin1') : raw.toString('latin1'),
      );
    }
  }
  return chunks.join('\n');
}
