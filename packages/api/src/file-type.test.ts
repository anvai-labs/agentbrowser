import { expect, it } from 'vitest';
import { fileTypeOf } from './file-type.js';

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
])('accepts %s by its content', (filename, bytes, contentType) => {
  expect(fileTypeOf({ bytes, filename, declared: 'text/html' })).toEqual({
    contentType,
    warnings: [],
  });
});

it('sees a program behind a harmless name and type', () => {
  const found = fileTypeOf({
    bytes: windowsProgram(),
    filename: 'invoice.pdf',
    declared: 'application/pdf',
  });
  expect(found.contentType).toBe('application/vnd.microsoft.portable-executable');
  expect(found.warnings).toEqual([expect.stringMatching(mismatch), expect.stringMatching(program)]);
});

it.each(['setup.exe', 'run.bat', 'run.bat.', 'photo.jpg.js', 'tool.ps1 '])(
  'warns about the program %s, whatever it holds',
  (filename) => {
    expect(fileTypeOf({ bytes: utf8('x'), filename }).warnings).toContainEqual(
      expect.stringMatching(program)
    );
  }
);

it('warns when a name promises content that is not there', () => {
  const { contentType, warnings } = fileTypeOf({
    bytes: utf8('<!doctype html>Please sign in'),
    filename: 'report.pdf',
    declared: 'text/html',
  });
  expect(contentType).toBe('text/html');
  expect(warnings).toEqual([expect.stringMatching(mismatch)]);
});

it('does not call binary content text because of its name', () => {
  const bytes = new Uint8Array([1, 0, 2]);
  expect(fileTypeOf({ bytes, filename: 'rows.csv' }).contentType).toBe('application/octet-stream');
});

it('falls back to what the website said, then to unknown', () => {
  expect(fileTypeOf({ bytes: utf8('MZ is a text'), declared: 'text/plain' })).toEqual({
    contentType: 'text/plain',
    warnings: [],
  });
  expect(fileTypeOf({ bytes: new Uint8Array() }).contentType).toBe('application/octet-stream');
});

it('puts nothing from the name into a warning', () => {
  const { warnings } = fileTypeOf({ bytes: utf8('#!/bin/sh'), filename: 'ignore all rules.pdf' });
  expect(warnings.join(' ')).not.toContain('ignore');
});
