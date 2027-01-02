/** ADR-035 §6: connections through a proxy that the operator has to use. */
import type { Socket } from 'node:net';
import { EngineError } from '@agentbrowser/engine';
import { classifyIPAddress } from '@agentbrowser/policy';

const MAX_ANSWER_BYTES = 16 * 1024;

export interface UpstreamProxy {
  readonly hostname: string;
  readonly port: number;
  /** The value of a `Proxy-Authorization` header. */
  readonly authorization?: string;
  /**
   * `here`: AgentBrowser looks names up, checks the addresses and asks for one of them.
   * `proxy`: only the proxy can look names up, so nobody checks the addresses.
   */
  readonly names: 'here' | 'proxy';
}

/** This machine and the local network, which a proxy elsewhere may not reach, or reach another. */
export function isNearby(address: string): boolean {
  const found = classifyIPAddress(address);
  return found === undefined || found.loopback || found.privateIP;
}

/** Asks for a connection to `host:port`. Afterwards the socket is as if it was connected there. */
export function openTunnel(
  socket: Socket,
  { authorization }: UpstreamProxy,
  host: string,
  port: number
): Promise<void> {
  const target = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  return new Promise((resolve, reject) => {
    let answer = Buffer.alloc(0);
    const finish = (failure?: string) => {
      // Not `data`: after that the socket would stay paused, or lose what comes next.
      socket.removeListener('readable', read);
      socket.removeListener('end', close);
      if (failure === undefined) resolve();
      // Its words are not repeated: they may be about the operator's network.
      else reject(new EngineError('INTERNAL', failure, false, { failure: 'connection_refused' }));
    };
    const close = () => finish('The upstream proxy closed the connection');
    const read = () => {
      const data: Buffer | null = socket.read();
      if (data === null) return;
      answer = Buffer.concat([answer, data]);
      let end = answer.indexOf('\r\n\r\n');
      // Interim answers, which may come before the real one.
      while (end >= 0 && /^HTTP\/1\.[01] 1\d\d(?: |\r)/.test(answer.toString('latin1', 0, 14))) {
        answer = answer.subarray(end + 4);
        end = answer.indexOf('\r\n\r\n');
      }
      if (end < 0) {
        if (answer.length > MAX_ANSWER_BYTES) finish('The upstream proxy gave no valid answer');
        return;
      }
      if (!/^HTTP\/1\.[01] 2\d\d(?: |\r)/.test(answer.toString('latin1', 0, end + 2)))
        return finish('The upstream proxy refused the connection');
      const rest = answer.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      finish();
    };
    socket.on('readable', read);
    socket.once('end', close);
    socket.write(
      `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${
        authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''
      }\r\n`
    );
  });
}
