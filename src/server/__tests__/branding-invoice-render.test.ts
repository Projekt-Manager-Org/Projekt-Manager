/**
 * Renderer tests — brand logo (AC-746, AC-747) and invoice accent.
 *
 * Route-free, like `invoice-renderer-shape.test.ts`: the renderer is
 * pure-Node, so the branding surface can be pinned without HTTP, DB or
 * object storage in the way.
 *
 * Two properties matter here. The logo must actually reach the PDF as an
 * image XObject when a deployment configures one — "it did not throw" is
 * not evidence that anything was drawn. And a misconfigured asset must
 * still produce a valid invoice: this code path runs inside the issuance
 * transaction that holds the gapless number-sequence lock, so degrading
 * is mandatory and failing is not an option.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { BRANDING } from '../../config/brandingConfig.js';
import { DIST_ROOT } from '../staticRoot.js';
import { InvoiceRenderer } from '../services/InvoiceRenderer.js';
import { contentStreamText, countEmbeddedImages, drawnLogoSize } from '../../test/pdfInspect.js';
import { pdfA3Violations } from '../../test/verapdf.js';
import type { CompanyProfile, Invoice } from '../../domain/invoice.js';

const BRAND_DIR = path.join(DIST_ROOT, 'brand');
const LOGO_PATH = path.join(BRAND_DIR, 'ac362-logo.png');
const WIDE_LOGO_PATH = path.join(BRAND_DIR, 'ac362-wide.png');
const CORRUPT_LOGO_PATH = path.join(BRAND_DIR, 'ac362-corrupt.png');
const CMYK_LOGO_PATH = path.join(BRAND_DIR, 'ac747-cmyk.jpg');
const TRANSLUCENT_LOGO_PATH = path.join(BRAND_DIR, 'ac746-translucent.png');

/**
 * A real 1x1 PNG — pdf-lib parses it, so the embed path runs for real.
 * Smaller than the logo box on both axes, which is what makes it the
 * never-enlarge fixture.
 */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * A real 200x100 PNG — larger than the 140x42pt box on both axes, and
 * non-square, so fit-inside has to pick the tighter ratio (42/100) and
 * a stretch-to-fill would show up as a different width.
 */
const WIDE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAABG0lEQVR4nO3SQQkAIADAQHvZztC+LeEQ5OAC7LEx14brxvMCvmQsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYiYSwSxiJhLBLGImEsEsYicQCdbsgdbWH2cwAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * A valid 8-byte PNG signature followed by a body pdf-lib cannot parse.
 * Passes the magic-byte sniff in `logoAsset.ts` and reaches `embedPng`,
 * which is the seam this fixture exists to hold: the throw belongs to
 * the drawer, not to the issuance transaction above it.
 */
const CORRUPT_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);

const ORIGINAL_MARK = { ...BRANDING.mark };

function configureLogo(value: string | undefined): void {
  vi.spyOn(BRANDING, 'mark', 'get').mockReturnValue({ ...ORIGINAL_MARK, logo: value });
}

const profile: CompanyProfile = {
  id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
  companyName: 'Test Maler GmbH',
  address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
  taxId: '111/222/33333',
  ustId: 'DE123456789',
  iban: 'DE89370400440532013000',
  accentColor: '#f60',
  footerText: 'Vielen Dank.',
  defaultTaxMode: 'standard',
  version: 1,
  updatedAt: '2026-05-12T00:00:00Z',
  updatedBy: null,
};

const invoice: Invoice = {
  id: '00000000-0000-0000-0000-000000000001',
  number: 'RE-2026-0001',
  status: 'issued',
  projectId: '00000000-0000-0000-0000-000000000099',
  cancellationOf: null,
  issuer: {
    companyName: 'Test Maler GmbH',
    address: { street: 'Werkstr. 1', zip: '10115', city: 'Berlin' },
    taxId: '111/222/33333',
    ustId: 'DE123456789',
    iban: 'DE89370400440532013000',
    footerText: 'Vielen Dank.',
  },
  recipient: {
    name: 'Buyer GmbH',
    address: { street: 'Recipient Str. 1', zip: '20097', city: 'Hamburg' },
    ustId: null,
  },
  lines: [
    {
      description: 'Anstrich Fassade',
      quantity: 1,
      unit: 'pauschal',
      unitPrice: 1500,
      lineTotal: 1500,
      taxRate: 19,
    },
  ],
  taxMode: 'standard',
  profile: 'zugferd-en16931',
  totals: {
    perRate: [{ taxRate: 19, netSubtotal: 1500, taxAmount: 285 }],
    netGrandTotal: 1500,
    taxGrandTotal: 285,
    grossGrandTotal: 1785,
  },
  issueDate: '2026-05-12',
  performanceDate: '2026-04-10',
  cancellationReason: null,
  renderedPdfBinaryDescriptorId: null,
  projectArchived: false,
  version: 1,
  createdAt: '2026-05-12T00:00:00Z',
  updatedAt: '2026-05-12T00:00:00Z',
  createdBy: null,
  updatedBy: null,
};

beforeAll(async () => {
  mkdirSync(BRAND_DIR, { recursive: true });
  writeFileSync(LOGO_PATH, ONE_PIXEL_PNG);
  writeFileSync(WIDE_LOGO_PATH, WIDE_PNG);
  writeFileSync(CORRUPT_LOGO_PATH, CORRUPT_PNG);
  const translucent = sharp({
    create: {
      width: 20,
      height: 10,
      channels: 4,
      background: { r: 200, g: 30, b: 30, alpha: 0.5 },
    },
  });
  await translucent.clone().png().toFile(TRANSLUCENT_LOGO_PATH);
  await translucent.removeAlpha().toColourspace('cmyk').jpeg().toFile(CMYK_LOGO_PATH);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(LOGO_PATH, { force: true });
  rmSync(WIDE_LOGO_PATH, { force: true });
  rmSync(CORRUPT_LOGO_PATH, { force: true });
  rmSync(CMYK_LOGO_PATH, { force: true });
  rmSync(TRANSLUCENT_LOGO_PATH, { force: true });
});

describe('InvoiceRenderer branding', () => {
  it('AC-746: embeds the configured logo as an image XObject', async () => {
    configureLogo('/brand/ac362-logo.png');

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(await countEmbeddedImages(pdfBytes)).toBe(1);
  });

  it('AC-746: scales the logo to fit its box, preserving aspect ratio', async () => {
    configureLogo('/brand/ac362-wide.png');

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    // 200x100 into the 140x42pt box: the height ratio (0.42) is tighter
    // than the width ratio (0.7), so both axes take 0.42 and the 2:1
    // aspect survives. A stretch-to-fill would be 140x42.
    expect(await drawnLogoSize(pdfBytes)).toEqual({ width: 84, height: 42 });
  });

  it('AC-746: never enlarges a logo past its natural size', async () => {
    configureLogo('/brand/ac362-logo.png');

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    // 1x1 fits the box many times over; without the upper bound of 1 on
    // the scale factor it would be blown up to a blurry 42x42 banner.
    expect(await drawnLogoSize(pdfBytes)).toEqual({ width: 1, height: 1 });
  });

  it('draws no image when no logo is configured (the default install)', async () => {
    configureLogo(undefined);

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(await countEmbeddedImages(pdfBytes)).toBe(0);
  });

  it('AC-747: still renders a valid invoice when the configured asset is missing', async () => {
    configureLogo('/brand/ac362-typo.png');

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    // Degraded, not failed: a PDF came back, it just has no logo on it.
    expect(Buffer.from(pdfBytes).subarray(0, 5).toString()).toBe('%PDF-');
    expect(await countEmbeddedImages(pdfBytes)).toBe(0);
    expect(await drawnLogoSize(pdfBytes)).toBeNull();
  });

  it('AC-747: still renders a valid invoice when the asset has a good signature but a corrupt body', async () => {
    // The resolution-side sniff proves the signature only; the body is
    // parsed by the PDF engine, which throws on a file it cannot decode
    // (an APNG, a truncated copy). This runs inside the
    // issuance transaction holding the gapless number-sequence lock, so
    // the throw must be contained here or a cosmetic file stops every
    // issuance in the installation.
    configureLogo('/brand/ac362-corrupt.png');

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(Buffer.from(pdfBytes).subarray(0, 5).toString()).toBe('%PDF-');
    expect(await countEmbeddedImages(pdfBytes)).toBe(0);
  });

  it('AC-747: omits a CMYK logo, which PDF/A-3 forbids beside the RGB output intent', async () => {
    configureLogo('/brand/ac747-cmyk.jpg');

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(await countEmbeddedImages(pdfBytes)).toBe(0);
  });

  it('AC-693: an invoice with a translucent logo is a PDF/A-3', async () => {
    configureLogo('/brand/ac746-translucent.png');

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    expect(await countEmbeddedImages(pdfBytes)).toBe(1);
    expect(pdfA3Violations({ logo: pdfBytes })).toEqual({ logo: [] });
  }, 120_000); // The first run pulls the image.

  it('paints the table rules in the profile accent', async () => {
    configureLogo(undefined);

    const { pdfBytes } = await new InvoiceRenderer().render({ invoice, companyProfile: profile });

    // `#f60` -> rgb(1, 0.4, 0), written as a fill-colour operator.
    expect(await contentStreamText(pdfBytes)).toContain('1 0.4 0 rg');
  });

  it('falls back to the brand accent when the profile sets none', async () => {
    configureLogo(undefined);

    const { pdfBytes } = await new InvoiceRenderer().render({
      invoice,
      companyProfile: { ...profile, accentColor: null },
    });

    // BRANDING.accent.light is #2563eb -> 0.145… 0.388… 0.921…
    const stream = await contentStreamText(pdfBytes);
    expect(stream).not.toContain('1 0.4 0 rg');
    expect(stream).toMatch(/0\.145\d* 0\.388\d* 0\.921\d* rg/);
  });

  it('falls back rather than throwing on a malformed accent value', async () => {
    configureLogo(undefined);

    const { pdfBytes } = await new InvoiceRenderer().render({
      invoice,
      companyProfile: { ...profile, accentColor: 'not-a-color' },
    });

    // The route layer pattern-pins `accentColor`, but the import path
    // does not — a restored envelope can carry anything, so the render
    // must land on the brand accent, not merely survive. `%PDF-` alone
    // is true of a black or grey render too.
    expect(Buffer.from(pdfBytes).subarray(0, 5).toString()).toBe('%PDF-');
    expect(await contentStreamText(pdfBytes)).toMatch(/0\.145\d* 0\.388\d* 0\.921\d* rg/);
  });
});
