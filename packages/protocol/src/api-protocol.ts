import { INTERACTION_GUIDANCE } from './interaction-guidance.js';

/**
 * Which generation of the API a client and a service speak. It changes only when old clients can
 * no longer work with new services, not with every release.
 */
export const API_PROTOCOL = 1;

/** Carried by requests and responses. A side that does not send it is older than this check. */
export const API_PROTOCOL_HEADER = 'x-agentbrowser-protocol';

/** Anything but one plain number, such as a value that a proxy blanked or repeated, says nothing. */
const spoken = (value: string | number | null | undefined) =>
  /^[1-9]\d{0,5}$/.test(String(value ?? '')) ? Number(value) : undefined;

/** What to do about it, or undefined when both speak the same or one of them does not say. */
export function protocolMismatch(sides: {
  readonly client: string | number | null | undefined;
  readonly service: string | number | null | undefined;
}): string | undefined {
  const client = spoken(sides.client);
  const service = spoken(sides.service);
  if (client === undefined || service === undefined || client === service) return undefined;
  const [older, newer] = client < service ? ['client', service] : ['service', client];
  return `This client speaks AgentBrowser protocol ${client}, and the service speaks ${service}. Update the ${older} to a release that speaks ${newer}.`;
}

/** What a client says about an answer that is not the service's own refusal: a write may have run. */
export function answerMismatch(
  method: string | undefined,
  service: string | null | undefined
): string | undefined {
  const mismatch = protocolMismatch({ client: API_PROTOCOL, service });
  if (mismatch === undefined || (method ?? 'GET') === 'GET') return mismatch;
  return `${mismatch} ${INTERACTION_GUIDANCE.uncertainWrite}`;
}
