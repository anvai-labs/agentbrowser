/**
 * `exactTarget`: input reaches the control that was named, or nothing. A browser clicks a point,
 * and types into whatever has the focus, so a click on a form can press the button in it.
 * These functions run in the page. They hold against ordinary pages, not against one that
 * replaces what it shows at the very moment of the click.
 */
import { EngineError } from '@agentbrowser/engine';
import type { ElementHandle } from 'playwright';

/** The few parts of the DOM used here: this package is built without its types. */
interface Node {
  readonly tagName?: string;
  readonly type?: string;
  readonly value?: string;
  readonly parentNode: Node | null;
  /** Of a shadow root. */
  readonly host?: Node;
  readonly control?: Node | null;
  readonly textContent?: string | null;
  readonly isContentEditable?: boolean;
  readonly shadowRoot?: { readonly activeElement: Node | null } | null;
  readonly ownerDocument: {
    readonly activeElement: Node | null;
    readonly defaultView: Window;
    getElementById(id: string): Node | null;
  };
  querySelectorAll(selector: string): ArrayLike<Node>;
  matches?(selector: string): boolean;
  getAttribute(name: string): string | null;
}
interface PressEvent {
  readonly isTrusted: boolean;
  readonly type: string;
  composedPath(): Node[];
  preventDefault(): void;
  stopImmediatePropagation(): void;
}
interface Window {
  addEventListener(type: string, listen: (event: PressEvent) => void, capture: boolean): void;
  removeEventListener(type: string, listen: (event: PressEvent) => void, capture: boolean): void;
}

/**
 * Stops each press that would reach another control. Undefined when the target is not a plain
 * control: with another one in or around it, one press can work both.
 */
function guardPresses(target: Node): { end(): { stopped: boolean; arrived: boolean } } | null {
  const ROLES =
    'button,link,checkbox,radio,switch,combobox,option,tab,slider,spinbutton,textbox,searchbox,' +
    'menuitem,menuitemcheckbox,menuitemradio,treeitem';
  const OUTER = `a[href],area[href],button,summary,label,[onclick],${ROLES.split(',')
    .map((role) => `[role="${role}"]`)
    .join()}`;
  const CONTROL =
    `${OUTER},input,select,textarea,option,[role="listbox"],[tabindex]:not([tabindex^="-"]),` +
    '[contenteditable]:not([contenteditable="false"])';
  const ownLabel = (node: Node) => node.tagName === 'LABEL' && node.control === target;
  /** What is in these cannot be seen from here. */
  const opaque = (node: Node) =>
    !!node.shadowRoot || /-|^(?:IFRAME|OBJECT|EMBED)$/.test(node.tagName ?? '');
  const inside = target.tagName === 'SELECT' ? [] : Array.from(target.querySelectorAll('*'));
  const around: Node[] = [];
  for (let up = target.parentNode ?? target.host; up; up = up.parentNode ?? up.host)
    around.push(up);
  const plain =
    !opaque(target) &&
    !inside.some((node) => opaque(node) || node.matches?.(CONTROL)) &&
    !around.some((node) => node.matches?.(OUTER) && !ownLabel(node));
  if (!plain) return null;

  const nameOf = () => {
    const names = (target.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
    const pictures = inside.map((node) => node.getAttribute('alt') ?? node.getAttribute('title'));
    return JSON.stringify([
      target.getAttribute('aria-label'),
      names.map((id) => target.ownerDocument.getElementById(id)?.textContent),
      target.textContent,
      target.getAttribute('title'),
      /^(?:submit|button|reset)$/.test(target.type ?? '') ? target.value : null,
      pictures,
    ]);
  };
  const name = nameOf();
  let stopped = false;
  let arrived = false;
  const check = (event: PressEvent) => {
    if (!event.isTrusted) return;
    const control = event.composedPath().find((node) => node.matches?.(CONTROL));
    const reaches = control === undefined || control === target || ownLabel(control);
    // While a press waited for its turn, or after the one before, it may be another control now.
    const renamed = /down$/.test(event.type) && nameOf() !== name;
    if (!stopped && reaches && !renamed) {
      arrived = true;
      return;
    }
    stopped = true;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const window = target.ownerDocument.defaultView;
  const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'];
  const end = () => {
    for (const event of events) window.removeEventListener(event, check, true);
    return { stopped, arrived };
  };
  for (const event of events) window.addEventListener(event, check, true);
  window.addEventListener('pagehide', end, true);
  return { end };
}

/** Whether typed characters go into this field. */
function takesText(target: Node): boolean {
  let focused = target.ownerDocument.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  if (focused !== target) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
  const buttons = /^(?:button|submit|reset|image|checkbox|radio|file|range|color)$/;
  return target.tagName === 'INPUT' && !buttons.test(target.type ?? '');
}

/** `started: false` promises that the page got nothing, so the action may be asked for and sent again. */
const refusal = (message: string, started: boolean) =>
  new EngineError('POLICY_DENIED', message, false, { reason: 'exact_target', started });

export async function pressOnly(target: ElementHandle, press: () => Promise<void>): Promise<void> {
  const guard = await target.evaluateHandle(guardPresses as never);
  if (!(await guard.evaluate((found) => found !== null)))
    throw refusal('This control has others in or around it.', false);
  let outcome = { stopped: false, arrived: true };
  try {
    await press();
  } finally {
    // A press that led to another page took the guard with it, so nothing was stopped.
    outcome = await guard
      .evaluate((found) => (found as unknown as { end(): typeof outcome }).end())
      .catch(() => outcome);
    await guard.dispose().catch(() => {});
  }
  if (!outcome.stopped) return;
  throw outcome.arrived
    ? refusal(
        'The rest of the click was stopped, because it would have reached another control. Part of it arrived, so observe before you go on.',
        true
      )
    : refusal('The click would have reached another control.', false);
}

export async function assertTakesText(target: ElementHandle, started: boolean): Promise<void> {
  // A field that is gone takes no text either.
  if (!(await target.evaluate(takesText as never).catch(() => false)))
    throw refusal(
      'Typing stopped: the focus is not in the named text field. Observe again and name the field.',
      started
    );
}

/** Policy rules know an option by its text, so it must be chosen by that. */
export async function assertPlainOptions(
  target: ElementHandle,
  values: readonly string[]
): Promise<void> {
  const texts = await target.evaluate(((node: {
    tagName: string;
    options: Iterable<{ label: string; value: string }>;
  }) =>
    node.tagName === 'SELECT'
      ? [...node.options].map(({ label, value }) => [label.trim(), value])
      : []) as never);
  const known = (wanted: string) => {
    const matches = (texts as [string, string][]).filter((option) => option.includes(wanted));
    return matches.length > 0 && matches.every(([label]) => label === wanted);
  };
  if (!values.every(known)) throw refusal('These are not choices of a plain drop-down.', false);
}
