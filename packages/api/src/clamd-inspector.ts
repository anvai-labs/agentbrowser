/**
 * Scans downloads with a running ClamAV daemon through its INSTREAM command:
 * the bytes go over a socket, so no shell and no temporary file is involved.
 * clamd has no authentication or encryption, which is why an address on
 * another machine needs an explicit opt-in.
 */
import { connect, type NetConnectOpts, type Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import type { DownloadInspector, DownloadSubject, DownloadVerdict } from './download-inspection.js';

export type ClamdAddress =
  { readonly path: string } | { readonly host: string; readonly port: number };

const MAX_REPLY_BYTES = 4096;
const LOOPBACK = new Set(['127.0.0.1', '::1']);

/** `AGENTBROWSER_CLAMD`: an absolute socket path, or `tcp://host:port`. Undefined when unset. */
export function clamdAddressFromEnvironment(env: NodeJS.ProcessEnv): ClamdAddress | undefined {
  const raw = env.AGENTBROWSER_CLAMD?.trim();
  if (!raw) return undefined;
  // A Windows path could be a pipe on another machine, and clamd only offers TCP there.
  if (process.platform !== 'win32' && isAbsolute(raw)) return { path: raw };
  const invalid = () =>
    new Error('AGENTBROWSER_CLAMD must be an absolute socket path or tcp://host:port');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  const port = Number(url.port);
  const extra = url.username || url.password || url.search || url.hash;
  if (
    url.protocol !== 'tcp:' ||
    !url.hostname ||
    !port ||
    extra ||
    !['', '/'].includes(url.pathname)
  )
    throw invalid();
  const named = url.hostname.replace(/^\[|\]$/g, '');
  // Not looked up: a hosts file may point the name elsewhere.
  const host = named === 'localhost' ? '127.0.0.1' : named;
  if (!LOOPBACK.has(host) && env.AGENTBROWSER_CLAMD_ALLOW_REMOTE !== '1')
    throw new Error(
      'AGENTBROWSER_CLAMD names another machine. Every downloaded file would be sent there unencrypted; set AGENTBROWSER_CLAMD_ALLOW_REMOTE=1 to accept that.'
    );
  return { host, port };
}

export const clamdInspector = (address: ClamdAddress): DownloadInspector => ({
  name: 'clamav',
  inspect: async ({ content }, signal) =>
    verdictFrom(await ask(address, 'INSTREAM', signal, content)),
});

/** The daemon's engine and signature versions, for example `ClamAV 1.4.1/27500/Fri Jan 1 …`. */
export const clamdVersion = (address: ClamdAddress, signal: AbortSignal): Promise<string> =>
  ask(address, 'VERSION', signal);

/** When the signatures were built, from a version reply; undefined when it does not say. */
export function signatureDate(version: string): Date | undefined {
  // clamd names no time zone, so this can be off by some hours.
  const date = new Date(`${version.split('/')[2] ?? ''} UTC`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const STALE_DAYS = 7;

/** What the operator should know about the scanner at startup; never stops the service. */
export async function clamdStartupWarning(
  address: ClamdAddress | undefined,
  now = Date.now()
): Promise<string | undefined> {
  if (address === undefined)
    return 'AGENTBROWSER_CLAMD is not set: downloaded files are not scanned for malware.';
  let version: string;
  try {
    version = await clamdVersion(address, AbortSignal.timeout(2000));
  } catch {
    return 'The ClamAV daemon in AGENTBROWSER_CLAMD does not answer: every download is refused until it does.';
  }
  const built = signatureDate(version);
  if (built === undefined)
    return 'The ClamAV daemon does not say how old its signatures are. Set EnableVersionCommand yes in clamd.conf, and check that freshclam runs.';
  const days = (now - built.getTime()) / 86_400_000;
  return days > STALE_DAYS
    ? `The ClamAV signatures are ${Math.floor(days)} days old. Check that freshclam runs.`
    : undefined;
}

/** Only an exact `OK` is clean; whatever else is not understood throws, which refuses the file. */
function verdictFrom(reply: string): DownloadVerdict {
  if (reply === 'stream: OK') return { verdict: 'clean' };
  if (reply.startsWith('INSTREAM size limit exceeded'))
    return { verdict: 'unscannable', reason: 'too-large' };
  const signature = /^stream: (.+) FOUND$/.exec(reply)?.[1];
  if (signature === undefined) throw new Error('Unexpected clamd reply');
  // Alerts about what ClamAV could not look into, not about a threat.
  if (signature.startsWith('Heuristics.Limits.Exceeded'))
    return { verdict: 'unscannable', reason: 'too-large' };
  if (signature.startsWith('Heuristics.Encrypted'))
    return { verdict: 'unscannable', reason: 'encrypted' };
  return { verdict: 'infected', signature };
}

/**
 * One command on its own connection; resolves with the complete NUL-terminated
 * reply. An `OK` before the whole file was sent is no verdict on it.
 */
function ask(
  address: ClamdAddress,
  command: 'INSTREAM' | 'VERSION',
  signal: AbortSignal,
  content?: DownloadSubject['content']
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ ...address, signal } as NetConnectOpts);
    let reply = Buffer.alloc(0);
    let sent = content === undefined;
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('clamd closed the connection without an answer')));
    socket.on('data', (data) => {
      reply = Buffer.concat([reply, data]);
      const end = reply.indexOf(0);
      if (end !== -1) {
        const text = reply.subarray(0, end).toString('latin1');
        if (!sent && text.endsWith('OK')) return fail(new Error('clamd answered too early'));
        resolve(text);
        socket.destroy();
      } else if (reply.length > MAX_REPLY_BYTES) fail(new Error('clamd answered too much'));
    });
    socket.write(`z${command}\0`);
    if (content === undefined) return;
    void (async () => {
      for await (const piece of content.read()) {
        // It answered, or failed: nobody reads the rest.
        if (socket.destroyed) return;
        const size = Buffer.alloc(4);
        size.writeUInt32BE(piece.length);
        socket.write(size);
        // As fast as clamd takes it, or a large file would wait in memory.
        if (!socket.write(piece)) await drained(socket);
      }
      socket.write(Buffer.alloc(4), () => {
        sent = true;
      });
    })().catch(fail);
  });
}

const drained = (socket: Socket): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      socket.off('drain', done);
      socket.off('close', done);
      resolve();
    };
    socket.once('drain', done);
    socket.once('close', done);
    if (socket.destroyed) done();
  });
