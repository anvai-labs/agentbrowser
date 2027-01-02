/**
 * What a downloaded file is, judged by its first bytes. Names and Content-Type
 * headers come from the website, so they can say anything.
 */

import type { ExaminedFile } from './downloaded-file.js';

interface Kind {
  readonly contentType: string;
  readonly program?: true;
}

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

const PDF: Kind = { contentType: 'application/pdf' };
const PNG: Kind = { contentType: 'image/png' };
const JPEG: Kind = { contentType: 'image/jpeg' };
const GIF: Kind = { contentType: 'image/gif' };
const ZIP: Kind = { contentType: 'application/zip' };
const GZIP: Kind = { contentType: 'application/gzip' };
const SEVEN_ZIP: Kind = { contentType: 'application/x-7z-compressed' };
const RAR: Kind = { contentType: 'application/vnd.rar' };
const RTF: Kind = { contentType: 'application/rtf' };
/** Old Office files, encrypted new ones, and Windows installers. */
const OLE: Kind = { contentType: 'application/x-ole-storage' };
const SCRIPT: Kind = { contentType: 'text/x-script', program: true };
const MACH: Kind = { contentType: 'application/x-mach-binary', program: true };
const JAVA: Kind = { contentType: 'application/java-vm', program: true };
const WINDOWS: Kind = {
  contentType: 'application/vnd.microsoft.portable-executable',
  program: true,
};

/** Formats with a fixed start. */
const SIGNATURES: ReadonlyArray<readonly [start: readonly number[], kind: Kind]> = [
  [ascii('%PDF-'), PDF],
  [[0x89, ...ascii('PNG\r\n')], PNG],
  [[0xff, 0xd8, 0xff], JPEG],
  [ascii('GIF8'), GIF],
  [[0x50, 0x4b, 0x03, 0x04], ZIP],
  [[0x50, 0x4b, 0x05, 0x06], ZIP],
  [[0x1f, 0x8b], GZIP],
  [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], SEVEN_ZIP],
  [ascii('Rar!\x1a\x07'), RAR],
  [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], OLE],
  [ascii('{\\rtf'), RTF],
  [[0x7f, ...ascii('ELF')], { contentType: 'application/x-elf', program: true }],
  [[0xcf, 0xfa, 0xed, 0xfe], MACH],
  [[0xce, 0xfa, 0xed, 0xfe], MACH],
  [[0xfe, 0xed, 0xfa, 0xcf], MACH],
  [[0xfe, 0xed, 0xfa, 0xce], MACH],
  [ascii('#!'), SCRIPT],
  [[0xef, 0xbb, 0xbf, ...ascii('#!')], SCRIPT],
  [
    [0x4c, 0, 0, 0, 0x01, 0x14, 0x02, 0],
    { contentType: 'application/x-ms-shortcut', program: true },
  ],
];

const endings = (names: string, kinds: readonly Kind[]) =>
  names.split(' ').map((name): [string, readonly Kind[]] => [name, kinds]);

/** What files with these endings start with. Endings not listed here are never called wrong. */
const EXPECTED: ReadonlyMap<string, readonly Kind[]> = new Map([
  ...endings('pdf', [PDF]),
  ...endings('png', [PNG]),
  ...endings('jpg jpeg', [JPEG]),
  ...endings('gif', [GIF]),
  ...endings('zip', [ZIP]),
  // Encrypted ones are stored the old way.
  ...endings('docx xlsx pptx', [ZIP, OLE]),
  ...endings('7z', [SEVEN_ZIP]),
  ...endings('rar', [RAR]),
  ...endings('gz tgz', [GZIP]),
]);

/** Text has no fixed start, so its name decides. */
const TEXT_TYPES: ReadonlyMap<string, string> = new Map([
  ['csv', 'text/csv'],
  ['json', 'application/json'],
  ['md', 'text/markdown'],
  ['tsv', 'text/tab-separated-values'],
  ['txt', 'text/plain'],
  ['xml', 'application/xml'],
]);

/** Endings that start or install a program when opened on one of the common systems. */
const PROGRAM_ENDINGS = new Set(
  (
    'apk app appimage application appx bat chm cmd com command cpl deb desktop dll dmg exe hta ' +
    'jar jnlp js jse lnk mobileconfig msi msix msixbundle msp pif pkg ps1 psm1 py pyw reg rpm run ' +
    'scf scpt scr sh terminal url vbe vbs workflow wsf'
  ).split(' ')
);

const startsWith = (bytes: Uint8Array, start: readonly number[]) =>
  bytes.length >= start.length && start.every((byte, index) => bytes[index] === byte);

function kindOf({ start: bytes, size }: Pick<ExaminedFile, 'start' | 'size'>): Kind | undefined {
  const known = SIGNATURES.find(([start]) => startsWith(bytes, start))?.[1];
  if (known !== undefined) return known;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // macOS programs for several processors and Java classes share a start. The next
  // number counts the processors, or is a Java version, and those begin at 45.
  if (bytes.length >= 8 && view.getUint32(0) === 0xcafebabe)
    return view.getUint32(4) < 45 ? MACH : JAVA;
  // Two letters alone could begin any text, so follow the pointer to the real header.
  if (bytes.length >= 0x40 && startsWith(bytes, ascii('MZ'))) {
    const header = view.getUint32(0x3c, true);
    const at = bytes.subarray(header, header + 4);
    // A header further in than we kept counts as one, or a program could hide that way.
    if (startsWith(at, ascii('PE\0\0')) || (at.length < 4 && header + 4 <= size)) return WINDOWS;
  }
  return undefined;
}

/** UTF-16 is full of zero bytes, but says so at its start. */
const isText = ({ start, textual }: Pick<ExaminedFile, 'start' | 'textual'>) =>
  startsWith(start, [0xff, 0xfe]) || startsWith(start, [0xfe, 0xff]) || textual;

/** Longer than any real ending; the name can be as long as the website likes. */
const NAME_END = 64;

/** The ending that decides what opens the file, in lower case. */
function endingOf(filename: string): string | undefined {
  // Windows opens `run.bat::$DATA`, `run.bat.` and `run.bat ` as `run.bat`.
  const visible = filename
    .slice(-NAME_END)
    .replace(/[\p{C}\s]/gu, '')
    .replace(/::\$data$/i, '');
  let end = visible.length;
  while (visible[end - 1] === '.') end--;
  return /\.([a-z0-9]{1,16})$/i.exec(visible.slice(0, end))?.[1]?.toLowerCase();
}

const MEDIA_TYPE = /^[\w!#$&^.+-]{1,100}\/[\w!#$&^.+-]{1,100}(?:;[\x20-\x7e]{0,100})?$/;

export interface FileType {
  readonly contentType: string;
  /** Whether it starts or installs something when opened. */
  readonly program: boolean;
  /** For the agent. Fixed text: nothing in it comes from the file or its name. */
  readonly warnings: readonly string[];
}

/** `declared`: what the website said, used only when the file does not tell. */
export function fileTypeOf(file: {
  readonly examined: Omit<ExaminedFile, 'sha256'>;
  readonly filename?: string | undefined;
  /** Other names that it goes by: any of them can show that it is a program. */
  readonly alsoNamed?: readonly string[];
  readonly declared?: string | undefined;
}): FileType {
  const ending = endingOf(file.filename ?? '') ?? '';
  const kind = kindOf(file.examined);
  const text = isText(file.examined) ? TEXT_TYPES.get(ending) : undefined;
  const declared =
    file.declared !== undefined && MEDIA_TYPE.test(file.declared) ? file.declared : undefined;
  const expected = EXPECTED.get(ending) ?? (TEXT_TYPES.has(ending) ? [] : undefined);
  const wrong =
    kind === undefined
      ? expected !== undefined && expected.length > 0
      : expected !== undefined && !expected.includes(kind);
  const program =
    kind?.program === true ||
    [ending, ...(file.alsoNamed ?? []).map(endingOf)].some((end) => PROGRAM_ENDINGS.has(end ?? ''));
  return {
    program,
    contentType: kind?.contentType ?? text ?? declared ?? 'application/octet-stream',
    warnings: [
      ...(wrong ? ["The content does not match the type that the file's name says."] : []),
      ...(program
        ? ['This file is a program. Do not open or run it unless the user asked for it.']
        : []),
    ],
  };
}

/** The name in an address, for a file that was given none. */
export function nameInUrl(url: string): string {
  const name = new URL(url).pathname.split('/').at(-1) ?? '';
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}
