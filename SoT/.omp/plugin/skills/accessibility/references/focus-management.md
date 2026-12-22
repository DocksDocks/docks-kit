# Focus management — traps, restore, roving tabindex

## Contents

- [Manual focus trap (when `<dialog>` is not an option)](#manual-focus-trap-when-dialog-is-not-an-option)
- [Restore-on-close](#restore-on-close)
- [Roving tabindex](#roving-tabindex)
- [`aria-activedescendant`](#aria-activedescendant)
- [Choosing between the two](#choosing-between-the-two)
- [Portals and focus order](#portals-and-focus-order)

## Manual focus trap (when `<dialog>` is not an option)

Prefer native `<dialog>` with `showModal()` first: the browser natively handles top-layer stacking (including nested dialogs), multi-overlay inertness, Escape dismissal, and focus containment (still capture the invoker element and restore focus explicitly on close). When native `<dialog>` is not an option, use a supported focus-management utility or headless dialog primitive (Radix Dialog, React Aria `FocusScope` / `useDialog`, or Floating UI `FloatingFocusManager`).

Only hand-roll an `inert` trap when neither native `<dialog>` nor a focus-management utility is available. Mount every overlay panel as a direct child of `document.body` (portal), track an explicit overlay stack so opening a pre-mounted panel clears its `inert` state and closing restores background siblings only when the stack empties, reveal the active panel (`panel.hidden = false`) before focusing it, hide a dismissed panel (`panel.hidden = true`) before running `syncInert()` and restoring background focus, route `Escape` (`keydown`) directly through `closeOverlay(panel)`, prioritize `[autofocus]` before general tabbables, and verify that focus actually landed inside the panel (skipping `display: none` or unfocusable candidates and falling back to `tabindex="-1"` on the panel itself):

```js
// Manual fallback: stack-managed inert trap (mount each panel as a direct child of document.body)
const overlayStack = []; // Array<{ panel: HTMLElement, invoker: HTMLElement | null }>
const baseInert = new Map(); // Element -> original inert state before the first overlay opened

function syncInert() {
  if (overlayStack.length === 0) {
    for (const [el, wasInert] of baseInert) {
      if (el.isConnected) el.inert = wasInert;
    }
    baseInert.clear();
    return;
  }
  const top = overlayStack[overlayStack.length - 1].panel;
  for (const child of document.body.children) {
    if (!baseInert.has(child)) baseInert.set(child, Boolean(child.inert));
    child.inert = !(child === top || child.contains(top));
  }
}

function focusInitial(panel) {
  const general =
    'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const candidates = [
    ...panel.querySelectorAll("[autofocus]"),
    ...panel.querySelectorAll(general),
  ];
  for (const el of candidates) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.matches(":disabled") || el.hasAttribute("hidden") || el.closest("[hidden], [inert]")) continue;
    el.focus();
    // Skip display:none, visibility:hidden, or otherwise unfocusable candidates.
    if (document.activeElement === el && panel.contains(document.activeElement)) return;
  }
  // Explicit internal fallback target when no child can receive focus.
  if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
  panel.focus();
}

function onOverlayKeyDown(e) {
  if (e.defaultPrevented || e.key !== "Escape" || overlayStack.length === 0) return;
  const top = overlayStack[overlayStack.length - 1].panel;
  e.preventDefault();
  closeOverlay(top);
}

function openOverlay(panel) {
  if (overlayStack.some((entry) => entry.panel === panel)) return;
  const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlayStack.push({ panel, invoker });
  if (overlayStack.length === 1) document.addEventListener("keydown", onOverlayKeyDown);
  panel.hidden = false;
  syncInert();
  focusInitial(panel);
}

function closeOverlay(panel) {
  const index = overlayStack.findIndex((entry) => entry.panel === panel);
  if (index === -1) return;
  const wasTop = index === overlayStack.length - 1;
  const [{ invoker }] = overlayStack.splice(index, 1);
  if (overlayStack.length === 0) document.removeEventListener("keydown", onOverlayKeyDown);
  panel.hidden = true;
  syncInert();
  if (!wasTop) {
    if (overlayStack[index]?.invoker && panel.contains(overlayStack[index].invoker)) {
      overlayStack[index].invoker = invoker;
    }
    return;
  }
  const nextTop = overlayStack[overlayStack.length - 1]?.panel;
  if (nextTop) nextTop.hidden = false;
  if (invoker instanceof HTMLElement && invoker.isConnected && !invoker.closest("[hidden], [inert]")) {
    invoker.focus();
    if (document.activeElement === invoker) return;
  }
  if (nextTop) {
    focusInitial(nextTop);
  } else {
    document.querySelector('main[tabindex="-1"]')?.focus();
  }
}
```

Pressing `Escape` routes directly through `closeOverlay(top)`, so keyboard dismissal follows the exact same hide (`panel.hidden = true`), `syncInert()`, and focus-restore lifecycle as a close button. Because `syncInert()` derives inertness from the topmost stack entry and `openOverlay(panel)` reveals the panel before focusing it, a pre-mounted hidden sibling panel B that was inert while panel A was open becomes visible and interactive when B opens on top, closing B hides B before re-enabling A and restoring focus into A, and closing A hides A before restoring the page (leaving elements that were already `inert` untouched).

Only fall back to a keydown Tab-wrap when you cannot mark siblings inert. Enforce **one active dialog per document** by tracking `activeTabWrapPanel` and dismissing any prior open panel before opening a second, so two dialogs never coexist with ambiguous `Tab` or `Escape` handling. Give the fallback its own self-contained open and close lifecycle (`openTabWrapDialog(panel)` and `closeTabWrapDialog(panel)` below) instead of calling `closeOverlay(panel)` from the `inert` stack. On open, dismiss any already-open panel first (preserving an external trigger when clicking outside the prior panel), save the invoker, reveal the overlay (`panel.hidden = false`), attach the keydown listener, and move initial focus inside (`[autofocus]`, first focusable child, or `panel` with `tabindex="-1"`), because Tab wrapping alone never moves focus into the overlay. On dismissal (both `Escape` and close-button clicks), call `closeTabWrapDialog(panel)` to clear `activeTabWrapPanel`, remove the listener, hide `panel.hidden = true`, and restore focus to the invoker. Exclude effectively disabled controls with `!el.matches(":disabled")` so descendants of `<fieldset disabled>` are skipped as well as directly disabled controls. When `document.activeElement` is the dialog container (`tabindex="-1"`) or a non-tabbable `[autofocus]` child outside `items`, route `Tab` to the first tabbable item and `Shift+Tab` to the last so focus cannot escape to background controls:

```js
// Standalone Tab-wrap fallback (without inert): one active dialog per document
let activeTabWrapPanel = null;
const tabWrapState = new WeakMap(); // panel -> { invoker: HTMLElement | null, onKeyDown: (e: KeyboardEvent) => void }

function isTabbable(el) {
  if (!(el instanceof HTMLElement)) return false;
  if (el.matches(":disabled") || el.hasAttribute("hidden") || el.closest("[hidden], [inert]")) return false;
  if (el.tagName === "INPUT" && el.type === "hidden") return false;
  if (el.tabIndex < 0) return false;
  if (el.getClientRects().length === 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.visibility !== "collapse";
}

function focusTabWrapInitial(panel) {
  const candidates = [
    ...panel.querySelectorAll("[autofocus]"),
    ...panel.querySelectorAll(
      'button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])'
    ),
  ];
  for (const el of candidates) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.matches(":disabled") || el.hasAttribute("hidden") || el.closest("[hidden], [inert]")) continue;
    el.focus();
    if (document.activeElement === el && panel.contains(document.activeElement)) return;
  }
  if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
  panel.focus();
}

function closeTabWrapDialog(panel) {
  const state = tabWrapState.get(panel);
  if (!state) return;
  tabWrapState.delete(panel);
  if (activeTabWrapPanel === panel) activeTabWrapPanel = null;
  document.removeEventListener("keydown", state.onKeyDown);
  panel.hidden = true;
  if (
    state.invoker instanceof HTMLElement &&
    state.invoker.isConnected &&
    !state.invoker.closest("[hidden], [inert]")
  ) {
    state.invoker.focus();
    if (document.activeElement === state.invoker) return;
  }
  document.querySelector('main[tabindex="-1"]')?.focus();
}

function openTabWrapDialog(panel) {
  if (activeTabWrapPanel === panel) return;
  const previous = activeTabWrapPanel;
  const currentActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const externalInvoker = previous && currentActive && !previous.contains(currentActive) ? currentActive : null;
  if (previous) closeTabWrapDialog(previous);
  const invoker =
    externalInvoker ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const onKeyDown = (e) => {
    if (e.defaultPrevented) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeTabWrapDialog(panel);
      return;
    }
    if (e.key !== "Tab") return;
    const items = [
      ...panel.querySelectorAll(
        'button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])'
      ),
    ].filter(isTabbable);
    if (items.length === 0) {
      if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
      panel.focus();
      e.preventDefault();
      return;
    }
    const first = items[0], last = items[items.length - 1];
    const index = items.indexOf(document.activeElement);
    if (index === -1) {
      (e.shiftKey ? last : first).focus();
      e.preventDefault();
    } else if (e.shiftKey && index === 0) {
      last.focus();
      e.preventDefault();
    } else if (!e.shiftKey && index === items.length - 1) {
      first.focus();
      e.preventDefault();
    }
  };
  activeTabWrapPanel = panel;
  tabWrapState.set(panel, { invoker, onKeyDown });
  panel.hidden = false;
  document.addEventListener("keydown", onKeyDown);
  focusTabWrapInitial(panel);
}
```

Box visibility (`getClientRects().length > 0`) alone does not prove tabbability: `disabled` (including controls inside `<fieldset disabled>`, which `!el.matches(":disabled")` excludes), negative `tabindex`, `inert` ancestors, `hidden`, `visibility: hidden`/`collapse`, `contenteditable`, and shadow DOM all affect focusability. This simplified fallback enforces one active dialog per document and assumes DOM tab order (no positive `tabindex > 0` reordering and no trailing radio-group tab-stop quirks). Prefer native `<dialog>.showModal()` or a maintained headless dialog library (Radix Dialog, React Aria, or Floating UI) for stacked dialogs or richer focus cases.

## Restore-on-close

Save the invoker **element reference** before moving focus, restore it on close:

```js
// BAD — id lookup: breaks when the trigger re-rendered or the id changed
const opener = document.getElementById("open-btn");

// GOOD — capture whatever actually had focus at open time
let invoker = null;
function open() {
  invoker = document.activeElement;
  showOverlay();
}
function close() {
  hideOverlay();
  if (invoker instanceof HTMLElement && invoker.isConnected) invoker.focus();
  else document.querySelector('main[tabindex="-1"]')?.focus();
}
```

If the invoker was destroyed while the overlay was open (deleted row, logged-out menu),
fall back to the nearest stable ancestor — never let focus drop to `<body>`, which resets
a screen-reader user to the top of the page.

## Roving tabindex

One tab stop for the whole composite; arrows move a single `tabindex="0"` between items:

```js
// items: the widget's focusable children in DOM order
function onArrow(items, current, dir) {
  const next = items[(items.indexOf(current) + dir + items.length) % items.length];
  current.tabIndex = -1;
  next.tabIndex = 0;
  next.focus();          // real DOM focus — browser scrolls it into view for free
  return next;
}
```

- Initial state: active item `tabindex="0"`, every other item `tabindex="-1"`.
- Tab from outside lands on the active item (not the first item) — state survives leaving.
- Pair with the matching state attribute (`aria-selected` on tabs, `aria-checked` on radios).
- Arrow wrapping is per-pattern. APG: tabs wrap (last → first, first → last). Menus may wrap; a menu that does not wrap must support Home/End. For tabs, Home/End are optional.

## `aria-activedescendant`

DOM focus stays on the container; assistive tech treats the referenced child as focused:

```html
<label for="person-input">Person</label>
<input id="person-input" role="combobox" aria-expanded="true" aria-controls="opts"
       aria-activedescendant="opt-2" />
<ul id="opts" role="listbox" aria-label="People">
  <li id="opt-1" role="option" aria-selected="false">Ada</li>
  <li id="opt-2" role="option" aria-selected="true">Grace</li>
</ul>
```

Arrow keys only update the `aria-activedescendant` value and the visual highlight. Because
no real focus moves, YOU must scroll the highlighted option into view
(`el.scrollIntoView({ block: "nearest" })`) — the browser won't.

## Choosing between the two

| Criterion | Roving tabindex | `aria-activedescendant` |
|---|---|---|
| DOM focus | moves per item | stays on the container |
| Scroll-into-view | free | manual |
| Focus must stay in a text input (combobox) | ✗ | ✓ — the reason comboboxes use it |
| Virtualized/windowed lists | awkward (item must exist to focus) | fine (only the id must resolve) |
| Implementation surface | tabIndex flips + `.focus()` | id bookkeeping + scroll + highlight styling |

Default to roving tabindex; switch to `aria-activedescendant` when focus must remain on an
input (combobox, searchable list) or items are virtualized.

## Portals and focus order

A portalled popover/menu renders outside its trigger's DOM position, so Tab after the
trigger goes to the trigger's DOM sibling — not into the popover. Options, in order:

1. Move focus INTO the popover on open (menus, dialogs — arrow/trap patterns apply).
2. Keep focus on the trigger and drive the popup via `aria-activedescendant` (combobox).
3. Non-modal popovers that don't take focus (tooltips): dismiss on `Escape` and on blur.

On close, restore per [Restore-on-close](#restore-on-close). Never leave focus inside a
now-hidden subtree — screen readers go silent and the next Tab starts from `<body>`.
