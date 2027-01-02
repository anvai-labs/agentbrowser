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
  readonly shadowRoot?: (Node & { readonly activeElement: Node | null }) | null;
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
  readonly customElements: { get(name: string): unknown };
  addEventListener(type: string, listen: (event: PressEvent) => void, capture: boolean): void;
  removeEventListener(type: string, listen: (event: PressEvent) => void, capture: boolean): void;
}

/**
 * Stops each press that would reach another control. Undefined when the target is not a plain
 * control: with another one in or around it, one press can work both.
 */
function guardPresses(
  target: Node,
  sameNames: boolean
): { end(): { stopped: boolean; arrived: boolean } } | null {
  const ROLES =
    'button,link,checkbox,radio,switch,combobox,option,tab,slider,spinbutton,textbox,searchbox,' +
    'menuitem,menuitemcheckbox,menuitemradio,treeitem';
  const OUTER = `a[href],area[href],button,summary,label,${ROLES.split(',')
    .map((role) => `[role="${role}"]`)
    .join()}`;
  const CONTROL =
    `${OUTER},input,select,textarea,option,[role="listbox"],[tabindex]:not([tabindex^="-"]),` +
    '[contenteditable]:not([contenteditable="false"])';
  const ownLabel = (node: Node) => node.tagName === 'LABEL' && node.control === target;
  const nativeButton = /^(?:BUTTON|A|INPUT)$/.test(target.tagName ?? '');
  /** What is in these cannot be seen from here. A closed part of an icon in a button is no control. */
  const opaque = (node: Node) =>
    /^(?:IFRAME|OBJECT|EMBED)$/.test(node.tagName ?? '') ||
    (!node.shadowRoot &&
      !nativeButton &&
      target.ownerDocument.defaultView.customElements.get((node.tagName ?? '').toLowerCase()) !==
        undefined);
  const inside: Node[] = [];
  const collect = (root: Node) => {
    for (const node of Array.from(root.querySelectorAll('*'))) {
      inside.push(node);
      if (node.shadowRoot) collect(node.shadowRoot);
    }
  };
  if (target.tagName !== 'SELECT') {
    if (target.shadowRoot) collect(target.shadowRoot);
    collect(target);
  }
  const around: Node[] = [];
  for (let up = target.parentNode ?? target.host; up; up = up.parentNode ?? up.host)
    around.push(up);
  /** Such as the link that fills a tab or a menu item. */
  const nameIn = (node: Node) =>
    node.getAttribute('aria-labelledby') || node.getAttribute('title')
      ? ''
      : (node.getAttribute('aria-label') ?? node.textContent ?? '').replace(/\s+/g, ' ').trim();
  const twin = (node: Node) => sameNames && nameIn(node) !== '' && nameIn(node) === nameIn(target);
  const twins = new Set(
    [...inside, ...around].filter((node) => node.matches?.(CONTROL) && twin(node))
  );
  const plain =
    !opaque(target) &&
    !inside.some((node) => opaque(node) || (node.matches?.(CONTROL) && !twins.has(node))) &&
    !around.some((node) => node.matches?.(OUTER) && !ownLabel(node) && !twins.has(node));
  if (!plain) return null;

  const nameOf = () => {
    // It is read again each time: a page may have put other parts in.
    const parts = Array.from(target.querySelectorAll('*'));
    const labels = [target, ...parts].flatMap((node) =>
      (node.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
    );
    return JSON.stringify([
      target.getAttribute('aria-label'),
      labels.map((id) => target.ownerDocument.getElementById(id)?.textContent),
      target.textContent,
      target.getAttribute('title'),
      /^(?:submit|button|reset)$/.test(target.type ?? '') ? target.value : null,
      parts.map((node) =>
        ['aria-label', 'alt', 'title'].map((attribute) => node.getAttribute(attribute))
      ),
    ]);
  };
  const name = nameOf();
  let stopped = false;
  let arrived = false;
  const check = (event: PressEvent) => {
    if (!event.isTrusted) return;
    const control = event.composedPath().find((node) => node.matches?.(CONTROL));
    const reaches =
      control === undefined || control === target || ownLabel(control) || twins.has(control);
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
  const events = [
    'keydown',
    'pointerdown',
    'mousedown',
    'pointerup',
    'mouseup',
    'click',
    'dblclick',
  ];
  const end = () => {
    for (const event of events) window.removeEventListener(event, check, true);
    return { stopped, arrived };
  };
  for (const event of events) window.addEventListener(event, check, true);
  window.addEventListener('pagehide', end, true);
  return { end };
}

/** Whether typed characters go into this field. */
function holdsFocus(target: Node): boolean {
  let focused = target.ownerDocument.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused === target;
}

/** After `holdsFocus`: a function that runs in the page cannot call another one. */
function takesText(target: Node): boolean {
  if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
  const buttons = /^(?:button|submit|reset|image|checkbox|radio|file|range|color)$/;
  return target.tagName === 'INPUT' && !buttons.test(target.type ?? '');
}

/** `started: false` promises that the page got nothing, so the action may be asked for and sent again. */
const refusal = (message: string, started: boolean) =>
  new EngineError('POLICY_DENIED', message, false, { reason: 'exact_target', started });

export type Exactness = true | 'name';

export async function pressOnly(
  target: ElementHandle,
  press: () => Promise<void>,
  exactness: Exactness = true
): Promise<void> {
  const guard = await target.evaluateHandle(guardPresses as never, exactness === 'name');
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
        'The rest was stopped, because it would have worked another control, such as the button that Enter presses in a form. Part of it arrived: observe, then name that control if you want it.',
        true
      )
    : refusal('It would have reached another control.', false);
}

const is = (target: ElementHandle, test: unknown): Promise<boolean> =>
  target.evaluate(test as () => boolean).catch(() => false);

/** A browser also finds the field of a label, which has another name. */
export async function assertField(target: ElementHandle): Promise<void> {
  if (!(await is(target, takesText))) throw refusal('This is not a text field itself.', false);
}

export async function assertTakesText(target: ElementHandle): Promise<void> {
  // A field that is gone takes no text either.
  if (!(await is(target, holdsFocus)) || !(await is(target, takesText)))
    throw refusal(
      'Typing stopped: the focus is not in the named text field. Observe again and name the field.',
      true
    );
}

/** Keys go to whatever has the focus. Enter also presses the button of the form around it. */
export async function keysOnly(
  target: ElementHandle,
  press: () => Promise<void>,
  exactness: Exactness
): Promise<void> {
  const focused = async () => {
    await target.focus();
    if (!(await is(target, holdsFocus)))
      throw refusal('The named control did not take the focus.', true);
    await press();
  };
  await pressOnly(target, focused, exactness);
}

/** A key in a drop-down chooses whatever option comes next, or starts with that letter. */
export async function assertNoChoice(target: ElementHandle, key: string): Promise<void> {
  const isList = (node: { tagName: string }) => node.tagName === 'SELECT';
  if (!/^(?:Shift\+)?(?:Tab|Escape)$/.test(key) && (await is(target, isList)))
    throw refusal('Use select, with the visible text of an option, instead of keys.', false);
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
