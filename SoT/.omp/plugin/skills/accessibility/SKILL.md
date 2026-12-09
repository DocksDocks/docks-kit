---
name: accessibility
description: "Use when making UI accessible: focus trap + restore-on-close in modals, roving tabindex, :focus-visible, skip links, Escape/Enter/Space + arrow-key handling, ARIA roles/states, accessible names, live regions, landmarks, visually-hidden text, prefers-reduced-motion guards; APG dialog/menu/combobox/tabs/disclosure; WCAG 2.2. Not for color contrast (use design-tokenization), touch-target size or visual polish (use make-interfaces-feel-better), or composition APIs (use react-component-patterns)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  updated: "2026-12-09"
  content_hash: "0ec0125aeb076248200ec3e2ea8dd2e45dc2d81945112da4fa491d466f4683a3"
---

# Accessibility

Accessibility work is behavioral, not visual. Can a keyboard-only user reach and operate every control? Does a screen reader announce what things are and when they change? Does the interface respect the user's motion setting? This skill covers five surfaces: focus, keyboard, ARIA, screen-reader semantics, and `prefers-reduced-motion`.

<constraint>
Semantic HTML first. No ARIA is better than bad ARIA. A native `<button>`, `<a href>`, `<label>`, `<dialog>`, or `<select>` gives focusability, keyboard activation, and announcements for free. An ARIA role is a promise: `role="button"` on a `<div>` announces "button" but implements nothing. You then owe `tabindex`, Enter AND Space activation, and the disabled state by hand. A missed key makes the widget lie to screen-reader users. Use ARIA only when no native element expresses the pattern (tabs, combobox, live regions).
</constraint>

<constraint>
Never remove a focus indicator without a replacement. `outline: none` on `:focus` makes keyboard navigation invisible to sighted keyboard users. Style `:focus-visible` instead: the ring shows on keyboard focus and not on mouse clicks. Focus order is DOM order: never use a positive `tabindex`, and never let CSS (`order`, `row-reverse`, absolute positioning) make the visual order contradict the tab order.
</constraint>

<constraint>
Every animation ships with a `prefers-reduced-motion` guard. Scaling, panning, parallax, and auto-playing motion can make users with vestibular disorders physically sick. Reduce does not mean remove: swap motion for opacity or color so the state change stays perceivable. The guard wraps motion-polish recipes (for example the press, cross-fade, and stagger values of make-interfaces-feel-better). Keep those values as the `no-preference` branch; do not retune them.
</constraint>

## Lint first

For an assessment, report gaps without editing. Apply the [check execution rule](../code-review/SKILL.md#check-execution) to every check, including browser checks. If the user authorizes changes, enable accessibility rules through `code-guardrails`:

- Oxlint: add `jsx-a11y` to the active configuration. If you add an explicit `plugins` list, preserve the default plugins too. ESLint: add `eslint-plugin-jsx-a11y` to the active configuration.
- Set to error at least `no-static-element-interactions`, `click-events-have-key-events`, `interactive-supports-focus`, `tabindex-no-positive`, `label-has-associated-control`, `alt-text`, `aria-props`, `aria-role`, and `role-has-required-aria-props`.
- For a running page, add axe-core to the end-to-end tests, for example `@axe-core/playwright`.

When the execution rule permits it, test keyboard operation, focus restoration, and reduced motion in the browser. Inspect behavior that trusted checks do not cover. If you cannot verify it without running the target, report that limit.

## Boundary with companion skills

| Ask | Owner |
|---|---|
| "this tap target is too small", hit-area sizing | `make-interfaces-feel-better` (owns the hit-area rule) |
| "text is unreadable in dark mode", contrast ratios, WCAG 1.4.x contrast audits | `design-tokenization` (owns the paired-token contrast contract) |
| Compound / slot / `asChild` / polymorphic component API design | `react-component-patterns` |
| Animation values, easing, springs, enter/exit polish | `make-interfaces-feel-better`, then this skill for the reduced-motion guard |

## Semantic HTML first

```html
<!-- BAD — announces nothing, not focusable, no keyboard activation -->
<div class="btn" onclick="save()">Save</div>

<!-- GOOD — focusable, announced as "button", Enter AND Space work, free disabled state -->
<button type="button" onclick="save()">Save</button>
```

Pick the native element: navigates → `<a href>`; performs an action → `<button>`; form field → `<input>`/`<select>`/`<textarea>` with a real `<label>`; modal → `<dialog>`; collapsible section → `<details>`/`<summary>` or button + `aria-expanded`. Only after those, use ARIA per the widget table below.

## Focus management

**Modals: prefer native `<dialog>` + `showModal()`.** It supplies `::backdrop`, makes everything outside `inert`, closes on Escape, exposes modal semantics, and moves initial focus inside. It does not guarantee focus restoration to the invoker: capture the invoking element reference and restore focus explicitly on close.

```html
<dialog id="confirm" aria-labelledby="confirm-title">
  <h2 id="confirm-title">Discard draft?</h2>
  <button autofocus>Cancel</button>
  <button data-action="discard">Discard</button>
</dialog>
```

- Set initial focus to the least destructive control. Use `autofocus` when the project permits it; otherwise focus the control after `showModal()`. Never put `tabindex` on `<dialog>` itself.
- `dialog.show()` (non-modal) does NOT trap focus or make the page inert.
- Hand-rolled overlay (portal, no `<dialog>`)? You own the whole trap: Tab/Shift+Tab wrap inside, Escape closes, and focus returns to the invoker *element reference* on close (an id lookup breaks if the trigger re-rendered). Implementation: [references/focus-management.md](references/focus-management.md).

**Composite widgets are ONE tab stop.** Tabs, menus, listboxes, radio groups: Tab enters the widget, arrow keys move inside it, Tab leaves. Two mechanisms: roving tabindex (active item `tabindex="0"`, all others `-1`, arrows move the `0` and call `.focus()`; the browser scrolls the item into view) or `aria-activedescendant` (DOM focus stays on the container). Code and tradeoffs: [references/focus-management.md](references/focus-management.md).

```css
/* BAD — kills the ring for keyboard users too */
button:focus { outline: none; }

/* GOOD — ring on keyboard focus only, offset so it never hugs the edge */
button:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
```

## Keyboard navigation

Key conventions (APG keyboard interface):

| Key | Convention |
|---|---|
| Tab / Shift+Tab | move between widgets and standalone controls, never within a composite |
| Arrow keys | move within a composite (tabs, menu, listbox, radio group, grid) |
| Enter | activate link/button, submit form, open the focused item |
| Space | activate button, toggle checkbox/switch, select option |
| Escape | close the nearest dismissible layer (dialog, menu, popover), one layer per press |
| Home / End | first / last item inside a composite |

- A `<button>` fires on Enter and Space natively. A `role="button"` div fires on neither until you wire both, and Space must call `preventDefault()` so it does not scroll the page.
- **Skip link**: the first focusable element on the page, visually hidden until focused:

```css
.skip-link { position: absolute; left: -9999px; }
.skip-link:focus { left: 8px; top: 8px; }   /* <a class="skip-link" href="#main"> */
```

Give the target `<main id="main" tabindex="-1">` so focus actually moves there.

## ARIA

**Accessible names**: `aria-labelledby` beats `aria-label`, which beats native content (label text, alt, button text).

- Icon-only button → `aria-label="Close"` (or visually-hidden text inside).
- A control with visible text must have that text INSIDE its accessible name (WCAG 2.5.3 Label in Name). Voice-control users say what they see; a different `aria-label` breaks "click Save".
- `aria-label` on a plain `<div>`/`<span>` with no role is ignored by most assistive tech. Name only things that have a role.
- A placeholder is not a label: it vanishes on input. Use a real `<label htmlFor>`.

**State and relationship attributes:**

| Attribute | Goes on | Gotcha |
|---|---|---|
| `aria-expanded` | the TRIGGER (button), not the panel | flip it in JS; forgetting is the #1 disclosure bug |
| `aria-controls` | trigger, pointing at panel id | weak AT support; harmless, do not rely on it |
| `aria-selected` | active tab / listbox option | pairs with roving tabindex |
| `aria-current="page"` | current nav link | nav is not a tablist; do not use `aria-selected` |
| `aria-hidden="true"` | decorative or visually-duplicated content | NEVER on a focusable element: it creates a ghost tab stop |
| `aria-disabled="true"` | control that should stay discoverable | unlike `disabled` it stays focusable and announced; still block the action in JS |

**Live regions** tell screen readers about async updates:

- `role="status"` (implicit `aria-live="polite"`): result counts, toasts, "saved".
- `role="alert"` (implicit `assertive`): errors only, because assertive interrupts current speech.
- The region must exist in the DOM BEFORE the update. Render the empty container first, then set its text. A container injected together with its message stays silent.

**Widget patterns** (roles, keys, and skeletons per widget: [references/aria-widget-patterns.md](references/aria-widget-patterns.md)):

| Widget | Core contract |
|---|---|
| Dialog (modal) | `role="dialog"` + `aria-modal="true"` + accessible name; trap + restore, or use `<dialog>` |
| Menu / menubar | `role="menu"` is for ACTION menus only; site navigation is `<nav>` + list, never `menu` |
| Combobox | `<input role="combobox">` + `aria-expanded` + popup + `aria-activedescendant` |
| Tabs | `tablist`/`tab`/`tabpanel`, arrows move between tabs, roving tabindex |
| Disclosure | button + `aria-expanded` (+ `aria-controls`); or native `<details>`/`<summary>` |

## Screen-reader semantics

- **Landmarks**: exactly one `<main>`. `<header>`/`<footer>`/`<nav>`/`<aside>` map to banner/contentinfo/navigation/complementary. Give each of several `<nav>`s a distinct label (`aria-label="Primary"`, `aria-label="Breadcrumb"`). Headings descend h1→h2→h3 without skipping: screen-reader users navigate by landmark and heading list, not by scrolling.
- **Three hiding modes. Pick by audience:**

| Goal | Technique |
|---|---|
| Hidden from everyone | `hidden` attribute / `display: none` |
| Visible, silent for assistive tech (decorative icon) | `aria-hidden="true"` |
| Invisible, still announced (extra context for screen readers) | visually-hidden class below |

```css
.visually-hidden { /* Tailwind ships this as `sr-only` */
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
}
```

## prefers-reduced-motion: the guard every animation needs

Media feature values: `no-preference` / `reduce`.

```css
/* GOOD — swap the vestibular trigger (translate/scale) for a calm equivalent */
.toast { animation: slide-up 0.3s ease-out; }
@media (prefers-reduced-motion: reduce) {
  .toast { animation: fade-in 0.3s linear; }  /* same state change, no motion */
}
```

- Prefer per-animation swaps. The global kill-switch (`* { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }`) is only a retrofit safety net: it cannot tell decorative motion from state-conveying motion. Use `0.01ms`, not `0`, so `transitionend` handlers still fire (a transition with a combined duration of 0s never starts).
- JS: `matchMedia("(prefers-reduced-motion: reduce)")`. Read `.matches` and subscribe to `change`.
- Motion / framer-motion: wrap the tree in `MotionConfig` with `reducedMotion="user"` (it disables transform and layout animations and keeps opacity and color), or branch per component with `useReducedMotion()`.
- Tailwind: `motion-safe:` / `motion-reduce:` variants, for example `motion-safe:transition-transform motion-reduce:transition-none`.
- `scroll-behavior: smooth` is motion too. Gate it behind the same query.

## React specifics

- ARIA attributes keep their dashes in JSX (`aria-label`, `aria-expanded`), unlike other camelCased props. `htmlFor` replaces `for` on `<label>`.
- `tabIndex`: use only `0` and `-1`.
- Move focus imperatively via refs (`ref.current?.focus()`) after route changes and item deletions. Focus does not follow state updates by itself.
- Portalled popovers escape DOM order and break the Tab sequence. Manage focus across the portal boundary ([references/focus-management.md](references/focus-management.md)).

## WCAG 2.2: what changed (audit vocabulary)

WCAG 2.2 adds these criteria to 2.1 and removes 4.1.1 Parsing:

| New in 2.2 | Level | One-liner |
|---|---|---|
| 2.4.11 Focus Not Obscured (Minimum) | AA | sticky headers/footers must not fully hide the focused element |
| 2.5.7 Dragging Movements | AA | every drag interaction needs a single-pointer alternative |
| 2.5.8 Target Size (Minimum) | AA | pointer-target floor; the sizing rule itself lives in `make-interfaces-feel-better` |
| 3.2.6 Consistent Help | A | help entry points sit in the same place on every page |
| 3.3.7 Redundant Entry | A | do not ask for the same information twice in one flow |
| 3.3.8 Accessible Authentication (Minimum) | AA | no cognitive test (transcription, puzzles) to log in |
| 2.4.12 / 2.4.13 / 3.3.9 | AAA | enhanced focus-not-obscured / focus-appearance / auth variants |

## References

- [references/focus-management.md](references/focus-management.md): manual focus trap, restore-on-close, roving tabindex vs `aria-activedescendant`, portal gotchas
- [references/aria-widget-patterns.md](references/aria-widget-patterns.md): APG contracts and skeletons for dialog, menu/menubar, combobox, tabs, disclosure
- APG patterns index: https://www.w3.org/WAI/ARIA/apg/patterns/

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
