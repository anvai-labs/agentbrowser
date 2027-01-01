/**
 * What a downloaded file is, judged by its first bytes. Names and Content-Type
 * headers come from the website, so they can say anything.
 */

interface Kind {
  readonly contentType: string;
  /** Name endings that fit, without the dot. */
  readonly extensions: readonly string[];
  readonly program?: true;
}

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

const ZIP: Kind = {
  contentType: 'application/zip',
  // Formats that are ZIP archives inside.
  extensions: [
    'zip',
    'docx',
    'xlsx',
    'pptx',
    'odt',
    'ods',
    'odp',
    'epub',
    'jar',
    'apk',
    'kmz',
    'whl',
    'xpi',
  ],
};

/** Formats with a fixed start. */
const SIGNATURES: ReadonlyArray<readonly [start: readonly number[], kind: Kind]> = [
  [ascii('%PDF-'), { contentType: 'application/pdf', extensions: ['pdf', 'ai'] }],
  [[0x89, ...ascii('PNG\r\n')], { contentType: 'image/png', extensions: ['png'] }],
  [[0xff, 0xd8, 0xff], { contentType: 'image/jpeg', extensions: ['jpg', 'jpeg', 'jfif'] }],
  [ascii('GIF8'), { contentType: 'image/gif', extensions: ['gif'] }],
  [[0x50, 0x4b, 0x03, 0x04], ZIP],
  [[0x50, 0x4b, 0x05, 0x06], ZIP],
  [[0x1f, 0x8b], { contentType: 'application/gzip', extensions: ['gz', 'tgz', 'svgz'] }],
  [
    [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c],
    { contentType: 'application/x-7z-compressed', extensions: ['7z'] },
  ],
  [ascii('Rar!\x1a\x07'), { contentType: 'application/vnd.rar', extensions: ['rar'] }],
  [
    [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
    { contentType: 'application/x-ole-storage', extensions: ['doc', 'xls', 'ppt', 'msi', 'msg'] },
  ],
  [ascii('{\\rtf'), { contentType: 'application/rtf', extensions: ['rtf', 'doc'] }],
  [
    [0x7f, ...ascii('ELF')],
    { contentType: 'application/x-elf', extensions: ['so', 'bin', 'o', 'run'], program: true },
  ],
  ...[
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xfe, 0xed, 0xfa, 0xce],
  ].map((start): readonly [number[], Kind] => [
    start,
    { contentType: 'application/x-mach-binary', extensions: ['dylib', 'bin', 'o'], program: true },
  ]),
  [
    ascii('#!'),
    {
      contentType: 'text/x-script',
      extensions: ['sh', 'bash', 'zsh', 'command', 'py', 'pl', 'rb', 'js', 'mjs', 'run'],
      program: true,
    },
  ],
];

const WINDOWS_PROGRAM: Kind = {
  contentType: 'application/vnd.microsoft.portable-executable',
  extensions: ['exe', 'dll', 'scr', 'sys', 'com', 'cpl', 'ocx'],
  program: true,
};

/** Text has no fixed start, so its name decides, once it is known to be text. */
const TEXT_TYPES: Readonly<Record<string, string>> = {
  csv: 'text/csv',
  json: 'application/json',
  md: 'text/markdown',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  xml: 'application/xml',
};

/** Endings that the systems we run on start as a program when opened. */
const PROGRAM_NAMES = new Set(
  'app bat cmd com command cpl desktop dll dmg exe hta jar js jse lnk msi msix pkg ps1 psm1 reg scpt scr sh vbe vbs wsf'.split(
    ' '
  )
);

const startsWith = (bytes: Uint8Array, start: readonly number[]) =>
  bytes.length >= start.length && start.every((byte, index) => bytes[index] === byte);

function signatureOf(bytes: Uint8Array): Kind | undefined {
  const known = SIGNATURES.find(([start]) => startsWith(bytes, start))?.[1];
  if (known !== undefined) return known;
  // Two letters alone could begin any text, so follow the pointer to the real header.
  if (startsWith(bytes, ascii('MZ')) && bytes.length >= 0x40) {
    const header = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0x3c, true);
    if (startsWith(bytes.subarray(header, header + 4), ascii('PE\0\0'))) return WINDOWS_PROGRAM;
  }
  return undefined;
}

function isText(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export interface FileType {
  readonly contentType: string;
  /** For the agent. Fixed text: nothing in it comes from the file or its name. */
  readonly warnings: readonly string[];
}

/** `declared`: what the website said, used only when the bytes do not tell. */
export function fileTypeOf(file: {
  readonly bytes: Uint8Array;
  readonly filename?: string | undefined;
  readonly declared?: string | undefined;
}): FileType {
  // A trailing dot or space is dropped by Windows, which then sees the ending before it.
  const name = (file.filename ?? '').toLowerCase().replace(/[. ]+$/, '');
  const extension = /\.([a-z0-9]{1,10})$/.exec(name)?.[1];
  const found = signatureOf(file.bytes);
  const named = extension === undefined ? undefined : TEXT_TYPES[extension];
  const text = named !== undefined && isText(file.bytes) ? named : undefined;
  const contentType = found?.contentType ?? text ?? (file.declared || 'application/octet-stream');
  const warnings: string[] = [];
  if (found !== undefined && extension !== undefined && !found.extensions.includes(extension))
    warnings.push(`The content is ${found.contentType}, which does not match the file's name.`);
  if (found === undefined && expectsSignature(extension))
    warnings.push("The content does not match the type that the file's name says.");
  if (found?.program || (extension !== undefined && PROGRAM_NAMES.has(extension)))
    warnings.push('This file is a program. Do not open or run it unless the user asked for it.');
  return { contentType, warnings };
}

/** Whether files with this ending always have a start we know. */
function expectsSignature(extension: string | undefined): boolean {
  return (
    extension !== undefined &&
    ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'zip', 'docx', 'xlsx', 'pptx', '7z', 'rar'].includes(
      extension
    )
  );
}
