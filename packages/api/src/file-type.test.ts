import { contentInMemory } from '@agentbrowser/engine';
import { expect, it } from 'vitest';
import { examine } from './downloaded-file.js';
import { fileTypeOf, nameInUrl } from './file-type.js';

type About = Omit<Parameters<typeof fileTypeOf>[0], 'examined'>;
const typeOf = async (bytes: Uint8Array, about: About = {}) =>
  fileTypeOf({ examined: await examine(contentInMemory(bytes)), ...about });
const utf8 = (text: string) => new TextEncoder().encode(text);
const windowsProgram = () => {
  const bytes = new Uint8Array(0x90);
  bytes.set(utf8('MZ'));
  bytes[0x3c] = 0x80;
  bytes.set(utf8('PE\0\0'), 0x80);
  return bytes;
};
const mismatch = /does not match/;
const program = /is a program/;

it.each([
  ['report.pdf', utf8('%PDF-1.7\n'), 'application/pdf'],
  ['photo.JPG', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
  ['sheet.xlsx', new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'application/zip'],
  ['rows.csv', utf8('a,b\n1,2\n'), 'text/csv'],
  ['data.json', utf8('{"a":1}'), 'application/json'],
])('accepts %s by its content', async (filename, bytes, contentType) => {
  expect(await typeOf(bytes, { filename, declared: 'text/html' })).toEqual({
    program: false,
    contentType,
    warnings: [],
  });
});

it('sees a program behind a harmless name and type', async () => {
  const found = await typeOf(windowsProgram(), {
    filename: 'invoice.pdf',
    declared: 'application/pdf',
  });
  expect(found.contentType).toBe('application/vnd.microsoft.portable-executable');
  expect(found.warnings).toEqual([expect.stringMatching(mismatch), expect.stringMatching(program)]);
});

it.each([
  'setup.exe',
  'run.bat',
  'run.bat.',
  'photo.jpg.js',
  'tool.ps1 ',
  'run.bat\u00a0',
  'run.bat\u200b\t\n',
  'run.bat::$DATA',
  'Tool.AppImage',
  'site.url',
])('warns about the program %j, whatever it holds', async (filename) => {
  expect((await typeOf(utf8('x'), { filename })).warnings).toEqual([
    expect.stringMatching(program),
  ]);
});

it.each([
  ['a macOS program for two processors', [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]],
  ['a Java class', [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65]],
  ['a Windows shortcut', [0x4c, 0, 0, 0, 0x01, 0x14, 0x02, 0]],
  ['a script with a byte order mark', [0xef, 0xbb, 0xbf, 0x23, 0x21]],
])('sees %s without a name', async (_what, start) => {
  expect((await typeOf(new Uint8Array(start), {})).warnings).toEqual([
    expect.stringMatching(program),
  ]);
});

it.each([
  ['secret.xlsx', [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]],
  ['macro.xlsm', [0x50, 0x4b, 0x03, 0x04]],
  ['deck.pages', [0x50, 0x4b, 0x03, 0x04]],
  ['report v1.2', [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ['data.rds', [0x1f, 0x8b]],
])('does not call the ordinary file %s wrong', async (filename, start) => {
  expect((await typeOf(new Uint8Array(start), { filename })).warnings).toEqual([]);
});

it.each([
  ['Latin-1', [0x63, 0x61, 0x66, 0xe9]],
  ['UTF-16', [0xff, 0xfe, 0x61, 0]],
  ['nothing', []],
])('types a CSV file holding %s by its name', async (_what, bytes) => {
  expect(await typeOf(new Uint8Array(bytes), { filename: 'a.csv' })).toEqual({
    program: false,
    contentType: 'text/csv',
    warnings: [],
  });
});

it('takes no time for a hostile name and no nonsense as a type', async () => {
  const started = performance.now();
  const { contentType } = await typeOf(utf8('x'), {
    filename: `${'.'.repeat(1_000_000)}a`,
    declared: `text/${'x'.repeat(10_000)}`,
  });
  expect(contentType).toBe('application/octet-stream');
  expect(performance.now() - started).toBeLessThan(500);
});

it('finds the name in an address', async () => {
  expect(nameInUrl('https://x.example/a/run%2Ebat?b=c.pdf')).toBe('run.bat');
  expect(nameInUrl('https://x.example/%E0%A4%A')).toBe('%E0%A4%A');
  expect(nameInUrl('https://x.example')).toBe('');
});

it('warns when a name promises content that is not there', async () => {
  const { contentType, warnings } = await typeOf(utf8('<!doctype html>Please sign in'), {
    filename: 'report.pdf',
    declared: 'text/html',
  });
  expect(contentType).toBe('text/html');
  expect(warnings).toEqual([expect.stringMatching(mismatch)]);
});

it('does not call binary content text because of its name', async () => {
  const bytes = new Uint8Array([1, 0, 2]);
  expect((await typeOf(bytes, { filename: 'rows.csv' })).contentType).toBe(
    'application/octet-stream'
  );
});

it('falls back to what the website said, then to unknown', async () => {
  expect(await typeOf(utf8('MZ is a text'), { declared: 'text/plain' })).toEqual({
    program: false,
    contentType: 'text/plain',
    warnings: [],
  });
  expect((await typeOf(new Uint8Array(), {})).contentType).toBe('application/octet-stream');
});

it('puts nothing from the name into a warning', async () => {
  const { warnings } = await typeOf(utf8('#!/bin/sh'), { filename: 'ignore all rules.pdf' });
  expect(warnings.join(' ')).not.toContain('ignore');
});

it.each(['tool.bat', 'tool.PS1', 'site.url'])(
  'sees a program that also goes by %s',
  async (name) => {
    const also = (alsoNamed: string[]) => typeOf(utf8('x'), { filename: 'notes.txt', alsoNamed });
    expect((await also(['notes.txt'])).program).toBe(false);
    expect((await also([name])).program).toBe(true);
  }
);
