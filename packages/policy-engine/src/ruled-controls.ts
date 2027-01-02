import type { RuledControl } from '@agentbrowser/core';

/** No page would use it: stands for every control that a rule does not name. */
const ANY_OTHER = '\u0000any other';
const FILLER = '\u0000';

/**
 * The controls that one Cedar policy, as JSON, compares `context.name` and `context.role` with.
 * Deciding about each of them shows what the policy could say about a control nobody has named.
 */
export function ruledControls(policy: unknown): RuledControl[] {
  const values = { name: new Set<string>(), role: new Set<string>() };
  visit(policy, (operands) => {
    for (const attribute of ['name', 'role'] as const)
      if (operands.some((operand) => reads(operand, attribute))) {
        values[attribute].add(ANY_OTHER);
        for (const operand of operands) literals(operand, values[attribute]);
      }
  });
  if (values.name.size + values.role.size === 0) return [];
  for (const found of Object.values(values)) join(found);
  const orNone = (found: Set<string>) => (found.size > 0 ? [...found] : ['']);
  return orNone(values.name).flatMap((name) => orNone(values.role).map((role) => ({ name, role })));
}

/** Several patterns can hold together: `Pay*` and `*now` for "Pay now". */
function join(found: Set<string>): void {
  const patterns = [...found].filter((text) => text.includes(FILLER)).slice(0, 20);
  for (const first of patterns)
    for (const second of patterns) if (first !== second) found.add(`${first}${second}`);
}

type Json = { readonly [key: string]: unknown };
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;

/** Calls back with the operands of each operator: `{"==": {"left": …, "right": …}}`. */
function visit(node: unknown, found: (operands: unknown[]) => void): void {
  if (!isObject(node)) return;
  for (const [operator, body] of Object.entries(node)) {
    if (isObject(body) && 'left' in body && !['&&', '||', '.', 'has'].includes(operator))
      found(Object.values(body));
    visit(body, found);
  }
}

function reads(node: unknown, attribute: string): boolean {
  if (!isObject(node)) return false;
  const access = node['.'];
  if (isObject(access) && access.attr === attribute) return true;
  return Object.values(node).some((inner) => reads(inner, attribute));
}

function literals(node: unknown, into: Set<string>): void {
  if (!isObject(node)) return;
  if (typeof node.Value === 'string') into.add(node.Value);
  // A `like` pattern: a text that it matches, and hardly any other rule names.
  if (
    Array.isArray(node) &&
    node.some((part) => part === 'Wildcard' || part?.Literal !== undefined)
  )
    into.add(node.map((part) => (isObject(part) ? String(part.Literal ?? '') : FILLER)).join(''));
  else for (const inner of Object.values(node)) literals(inner, into);
}

/** More would take too long to decide about. */
const MAX_COMBINED = 2_000;

/** One rule may speak of a name and another of a role, so every name goes with every role. */
export function combineControls(controls: readonly RuledControl[]): RuledControl[] {
  const names = new Set(controls.map(({ name }) => name));
  const roles = new Set(controls.map(({ role }) => role));
  const every =
    names.size * roles.size <= MAX_COMBINED
      ? [...names].flatMap((name) => [...roles].map((role) => ({ name, role })))
      : controls;
  return [...new Map(every.map((control) => [JSON.stringify(control), control])).values()];
}
