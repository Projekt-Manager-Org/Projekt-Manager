/** Names in the export archive (data-model.md §5.8 "Names"). */

import { describe, it, expect } from 'vitest';
import { createArchivePaths } from '../takeout-archive-layout.js';

const project = (over: Partial<{ id: string; number: string; title: string }> = {}) => ({
  id: 'p-1',
  number: '2026-001',
  title: 'Fassade',
  ...over,
});

const PDF = 'application/pdf';
const JPEG = 'image/jpeg';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const file = (fileName: string, mimeType = PDF) => ({ fileName, mimeType });

describe('AC-583: archive names', () => {
  it('keeps a title and file name that fit', () => {
    expect(createArchivePaths()(project({ title: 'Büro Süd' }), file('Aufmaß 1.pdf'))).toBe(
      'Projekte/2026-001 Büro Süd/Aufmaß 1.pdf',
    );
  });

  it.each([
    ['characters Windows forbids', 'Süd<>:"/\\|?*Hof', 'Süd Hof'],
    ['control characters and line breaks', 'a\u0000b\nc', 'a b c'],
    ['a trailing dot or space', 'Teil 1. ', 'Teil 1'],
    ['a relative path', 'x/../..', 'x'],
    ['characters that reverse the reading direction', 'x\u202efdp\u2066', 'xfdp'],
  ])('changes %s in a title', (_label, title, expected) => {
    expect(createArchivePaths()(project({ title }), file('a.pdf'))).toBe(
      `Projekte/2026-001 ${expected}/a.pdf`,
    );
  });

  it.each([
    ['CON.pdf', '_CON.pdf'],
    ['...', '_.pdf'],
    ['.pdf', '_.pdf'],
  ])('gives the file %j a name Windows accepts', (fileName, expected) => {
    expect(createArchivePaths()(project(), file(fileName))).toBe(
      `Projekte/2026-001 Fassade/${expected}`,
    );
  });

  it.each([
    ['Rechnung.html', PDF, 'Rechnung.html.pdf'],
    ['Rechnung.pdf.exe', PDF, 'Rechnung.pdf.exe.pdf'],
    ['Foto', JPEG, 'Foto.jpg'],
    ['Foto.jpeg', JPEG, 'Foto.jpeg'],
    ['Foto.png', JPEG, 'Foto.png.jpg'],
    ['Angebot.DOCX', DOCX, 'Angebot.DOCX'],
  ])('gives %j of type %s an extension of its type', (fileName, mimeType, expected) => {
    expect(createArchivePaths()(project(), { fileName, mimeType })).toBe(
      `Projekte/2026-001 Fassade/${expected}`,
    );
  });

  it('keeps names in a folder distinct, ignoring letter case', () => {
    const nextPath = createArchivePaths();
    const names = ['image.jpg', 'image.jpg', 'Image.JPG'].map((n) =>
      nextPath(project(), file(n, JPEG)),
    );
    expect(names).toEqual([
      'Projekte/2026-001 Fassade/image.jpg',
      'Projekte/2026-001 Fassade/image (2).jpg',
      'Projekte/2026-001 Fassade/Image (3).JPG',
    ]);
    // Another project's folder starts anew.
    expect(nextPath(project({ id: 'p-2', number: '2026-002' }), file('image.jpg', JPEG))).toBe(
      'Projekte/2026-002 Fassade/image.jpg',
    );
  });

  it('gives projects whose names become equal a folder each', () => {
    const nextPath = createArchivePaths();
    const title = 'x'.repeat(80);
    const a = nextPath(project({ number: 'N'.repeat(20), title }), file('a.pdf'));
    const b = nextPath(project({ id: 'p-2', number: 'n'.repeat(20), title }), file('a.pdf'));
    expect(b.toLowerCase()).not.toBe(a.toLowerCase());
  });

  it('shortens long names to a path of at most 140 characters, keeping the extension', () => {
    const nextPath = createArchivePaths();
    const long = project({ number: '1'.repeat(20), title: 't'.repeat(500) });
    // An emoji on the cut must not leave half a character.
    for (const stem of ['d'.repeat(251), 'd'.repeat(57) + '😀'.repeat(50)]) {
      for (let copy = 0; copy < 12; copy++) {
        const path = nextPath(long, file(`${stem}.docx`, DOCX));
        expect(path.length).toBeLessThanOrEqual(140);
        expect(path.endsWith('.docx')).toBe(true);
        expect(() => encodeURIComponent(path)).not.toThrow();
      }
    }
  });
});
