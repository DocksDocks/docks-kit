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
    if (el.hasAttribute("hidden") || el.closest("[hidden], [inert]")) continue;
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

Only fall back to a keydown Tab-wrap when you cannot mark siblings inert. On open, reveal the overlay (`panel.hidden = false`) and move initial focus inside it (`focusInitial(panel)` above, falling back to `tabindex="-1"` on the panel itself); Tab wrapping alone never moves focus into the overlay. On dismissal (including `Escape`), hide the panel before restoring focus to the invoker:

```js
// Fallback: wrap Tab/Shift+Tab at the edges of the overlay's tabbables.
// Move initial focus inside when opened: panel.hidden = false; focusInitial(panel);
function isTabbable(el) {
  if (el.disabled || el.hasAttribute("hidden") || el.closest("[inert]")) return false;
  if (el.tabIndex < 0) return false;
  if (el.getClientRects().length === 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.visibility !== "collapse";
}

panel.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    closeOverlay(panel);
    return;
  }
  if (e.key !== "Tab") return;
  const items = [...panel.querySelectorAll(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
  )].filter(isTabbable);
  if (items.length === 0) {
    if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
    panel.focus();
    e.preventDefault();
    return;
  }
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
    last.focus(); e.preventDefault();
  } else if (!e.shiftKey && document.activeElement === last) {
    first.focus(); e.preventDefault();
  }
});
```

Box visibility (`getClientRects().length > 0`) alone does not prove tabbability: `disabled`, negative `tabindex`, `inert` ancestors, `hidden`, `visibility: hidden`/`collapse`, `contenteditable`, and shadow DOM all affect focusability. If the project already ships a focus-trap utility or a headless-UI dialog, use that instead of extending the query.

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
