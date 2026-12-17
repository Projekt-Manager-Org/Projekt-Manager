/**
 * Theme colors, checked at their source. Stylesheets paint text and
 * backgrounds with semantic tokens only (the last tests here), so a rendered
 * text/surface pair is a token pair: these tests resolve tokens.css for both
 * themes, with the brand accent of brandingConfig.ts and the state fills of
 * stateConfig.ts. TEXT_ON states which pairs a component may form. Not
 * checked: that a text keeps to it on an enclosing element's surface, text
 * dimmed by `opacity`, and a translucent token tint as a surface, which
 * blends with what lies beneath, with the text on it.
 *
 * A token carries no font size, so every pair is held to 4.5:1; AC-748's
 * 3:1 for large text would need a size-bound token.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { BRANDING } from '@/config/brandingConfig';
import { STATE_CONFIGS, STATE_FALLBACK_COLOR } from '@/config/stateConfig';

const SRC = path.resolve(import.meta.dirname, '../..');
/** A stylesheet without its comments. */
const readCss = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const TOKENS = readCss(path.join(SRC, 'styles/tokens.css'));
/** Paints the page ground: its `html, body` rule follows the tokens.css import. */
const INDEX = readCss(path.join(SRC, 'index.css'));

const AA_TEXT = 4.5;
/** White text contrasts more with a darker color than black does. */
const MAX_DARK_LUMINANCE = Math.sqrt(1.05 * 0.05) - 0.05;

// --- Which text sits on which surface --------------------------------------

const BASE_SURFACES = [
  'surface-base',
  'surface-raised',
  'surface-muted',
  'surface-sunken',
  'surface-hover',
];
const STATUS_SURFACES = ['danger-bg', 'warning-bg', 'success-bg'];
const INVERSE_SURFACES = ['surface-inverse', 'surface-inverse-raised', 'surface-inverse-hover'];
const ON_BASE = [...BASE_SURFACES, ...STATUS_SURFACES];
/** Light slate-550 and amber-700 are below AA on surface-sunken (slate-200). */
const ON_BASE_NOT_SUNKEN = ON_BASE.filter((s) => s !== 'surface-sunken');
/** A `#…` entry is a state color: state fills are data, not tokens. */
const STATE_FILLS = [...STATE_CONFIGS.map((s) => s.color), STATE_FALLBACK_COLOR];

/** Each text token and the surfaces it may sit on. */
const TEXT_ON: Record<string, string[]> = {
  text: ON_BASE,
  'text-secondary': ON_BASE,
  'text-strong': ON_BASE,
  'danger-text': ON_BASE,
  'success-text': ON_BASE,
  'text-muted': ON_BASE_NOT_SUNKEN,
  'text-subtle': ON_BASE_NOT_SUNKEN,
  'warning-text': ON_BASE_NOT_SUNKEN,
  // The default accent fails on surface-muted (dark) and -sunken (light).
  accent: ['surface-base', 'surface-raised', 'surface-hover'],
  'text-on-accent': ['accent', 'accent-hover'],
  'text-on-state': ['success', ...STATE_FILLS],
  'text-on-inverse': INVERSE_SURFACES,
  'text-on-inverse-muted': INVERSE_SURFACES,
  'text-on-inverse-subtle': INVERSE_SURFACES,
  // tokens.css: passes on slate-800 and darker only, below AA on the
  // light theme's inverse-raised (slate-700) and inverse-hover fills.
  'accent-on-inverse': ['surface-inverse'],
};

/** Tokens a stylesheet uses as `color` that color no text. */
const NOT_TEXT: Record<string, string> = {
  success: 'BackupBadge icon tint',
  warning: 'BackupBadge icon tint',
  'danger-strong': 'BackupBadge icon tint',
};

/** Tokens a stylesheet uses as a background that no text pair covers. */
const NOT_SURFACE: Record<string, string> = {
  'text-subtle': 'disabled primary action; WCAG exempts disabled controls',
  'border-subtle': 'divider line',
  warning: 'aged-card dot',
};
/** Fills behind text that are bright by design in both themes. */
const FILLS = ['accent', 'accent-hover', 'success'];

// --- tokens.css, resolved --------------------------------------------------

function declarations(selector: string): Record<string, string> {
  const start = TOKENS.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`tokens.css has no ${selector} block`);
  const body = TOKENS.slice(start, TOKENS.indexOf('}', start));
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+|[a-z-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]),
  );
}

const BRAND = {
  '--brand-accent-light': BRANDING.accent.light,
  '--brand-accent-dark': BRANDING.accent.dark,
};
const LIGHT: Record<string, string> = { ...declarations(':root'), ...BRAND };
const DARK: Record<string, string> = { ...LIGHT, ...declarations("[data-theme='dark']") };
const THEMES = [
  ['light', LIGHT],
  ['dark', DARK],
] as const;

type Rgb = [number, number, number];

/** sRGB channels in 0–1 for the value forms tokens.css uses; throws on any other. */
function resolve(value: string, theme: Record<string, string>): Rgb {
  const v = value.trim();
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v);
  if (hex) return [1, 2, 3].map((i) => parseInt(hex[i]!, 16) / 255) as Rgb;
  if (v === 'black') return [0, 0, 0];
  const ref = /^var\((--[\w-]+)(?:,\s*(.+))?\)$/.exec(v);
  if (ref) {
    const [, name, fallback] = ref;
    if (theme[name!] !== undefined) return resolve(theme[name!]!, theme);
    if (fallback !== undefined) return resolve(fallback, theme);
    throw new Error(`undefined ${name}`);
  }
  const mix = /^color-mix\(in srgb,\s*(.+)\s+(\d+)%,\s*(.+)\)$/.exec(v);
  if (mix) {
    const [a, b, share] = [resolve(mix[1]!, theme), resolve(mix[3]!, theme), +mix[2]! / 100];
    return a.map((c, i) => c * share + b[i]! * (1 - share)) as Rgb;
  }
  throw new Error(`unsupported color value: ${v}`);
}

const color = (token: string, theme: Record<string, string>): Rgb =>
  resolve(token.startsWith('#') ? token : `var(--color-${token})`, theme);

function luminance(rgb: Rgb): number {
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

// --- What the stylesheets use ----------------------------------------------

function stylesheets(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return stylesheets(full);
    return e.name.endsWith('.css') ? [readCss(full)] : [];
  });
}

/** Every `color` and `background(-color|-image)` declaration under src/: [property, value]. */
const PAINT = stylesheets(SRC).flatMap((css) =>
  [...css.matchAll(/(?<![\w-])(color|background(?:-color|-image)?)\s*:\s*([^;}]+)/g)].map(
    (m) => [m[1]!, m[2]!.trim()] as const,
  ),
);
/** A token, with an optional token fallback; group 1 names it. */
const TOKEN_REF = /^var\(--color-([\w-]+)(?:,\s*var\(--color-[\w-]+\))?\)$/;
/** Text values that paint no color of their own. */
const NO_TEXT_PAINT = /^(?:inherit|currentColor)$/;
/** Background values that paint no color of their own, or a translucent (unchecked) tint of a token. */
const NO_SURFACE_PAINT =
  /^(?:transparent|inherit|none|rgba\(var\(--color-[\w-]+-rgb\),\s*[\d.]+\)|rgb\(from var\(--color-[\w-]+\) r g b \/ [\d.]+\))$/;

function used(properties: string[]): Set<string> {
  return new Set(
    PAINT.filter(([p]) => properties.includes(p)).flatMap(([, v]) => TOKEN_REF.exec(v)?.[1] ?? []),
  );
}

const SURFACES = new Set(Object.values(TEXT_ON).flat());

// --- Tests -----------------------------------------------------------------

describe.each(THEMES)('AC-748: text contrast, %s theme', (_, theme) => {
  const pairs = Object.entries(TEXT_ON).flatMap(([text, surfaces]) =>
    surfaces.map((surface) => [text, surface] as const),
  );

  it.each(pairs)('%s on %s meets 4.5:1', (text, surface) => {
    expect(contrast(color(text, theme), color(surface, theme))).toBeGreaterThanOrEqual(AA_TEXT);
  });
});

describe('AC-742: dark theme surfaces', () => {
  it('declares color-scheme dark, so browser controls render dark', () => {
    expect(DARK['color-scheme']).toBe('dark');
  });

  it('paints a dark page ground, so the white canvas never shows', () => {
    const root = /(?:^|\n)html,\s*body\s*\{([^}]*)\}/.exec(INDEX)?.[1] ?? '';
    const ground = /(?<![\w-])background(?:-color)?\s*:\s*([^;]+);/.exec(root)?.[1];
    expect(ground, 'index.css html, body background').toBeDefined();
    expect(luminance(resolve(ground!, DARK))).toBeLessThan(MAX_DARK_LUMINANCE);
  });

  it.each([...SURFACES].filter((s) => !s.startsWith('#') && !FILLS.includes(s)))(
    '%s is dark',
    (surface) => {
      expect(luminance(color(surface, DARK))).toBeLessThan(MAX_DARK_LUMINANCE);
    },
  );
});

describe('AC-748, AC-742: stylesheets paint text and backgrounds with checked tokens', () => {
  it('every `color` and background value is a token or paints no color of its own', () => {
    const raw = PAINT.filter(
      ([p, v]) => !TOKEN_REF.test(v) && !(p === 'color' ? NO_TEXT_PAINT : NO_SURFACE_PAINT).test(v),
    );
    expect(raw.map(([p, v]) => `${p}: ${v}`)).toEqual([]);
  });

  it('every `color` token is a text token above or not text', () => {
    const unchecked = [...used(['color'])].filter((t) => !(t in TEXT_ON) && !(t in NOT_TEXT));
    expect(unchecked).toEqual([]);
  });

  it('every background token is a surface above or carries no text', () => {
    const unchecked = [...used(['background', 'background-color'])].filter(
      (t) => !SURFACES.has(t) && !(t in NOT_SURFACE),
    );
    expect(unchecked).toEqual([]);
  });

  it('every exception above is still in use', () => {
    const stale = [
      ...Object.keys(NOT_TEXT).filter((t) => !used(['color']).has(t)),
      ...Object.keys(NOT_SURFACE).filter((t) => !used(['background', 'background-color']).has(t)),
    ];
    expect(stale).toEqual([]);
  });
});
