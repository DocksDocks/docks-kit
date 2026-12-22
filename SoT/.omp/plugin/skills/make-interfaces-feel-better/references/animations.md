# Animations

Interruptible animations, enter/exit transitions, contextual icon animations, and motion restraint.

## Contents

- [Interruptible Animations](#interruptible-animations)
- [Enter Animations: Split and Stagger](#enter-animations-split-and-stagger)
- [Exit Animations](#exit-animations)
- [Contextual Icon Animations](#contextual-icon-animations)
- [Scale on Press](#scale-on-press)
- [Skip Animation on Page Load](#skip-animation-on-page-load)
- [Motion Restraint](#motion-restraint)

## Interruptible Animations

Users change intent mid-interaction. If animations aren't interruptible, the interface feels broken.

### CSS Transitions vs. Keyframes

| | CSS Transitions | CSS Keyframe Animations |
| --- | --- | --- |
| **Behavior** | Interpolate toward latest state | Run on a fixed timeline |
| **Interruptible** | Yes — retargets mid-animation | No — restarts from beginning |
| **Use for** | Interactive state changes (hover, toggle, open/close) | Staged sequences that run once (enter animations, loading) |
| **Duration** | Fixed; retargets the value mid-flight, not the timeline | Fixed timeline, restarts from the beginning |

```css
/* Good: interruptible transition for a toggle */
.drawer {
  transform: translateX(-100%);
  transition: transform 200ms ease-out;
}
.drawer.open {
  transform: translateX(0);
}
@media (prefers-reduced-motion: reduce) {
  .drawer {
    transition: none;
  }
}

/* Clicking again mid-animation smoothly reverses without jank */
```

```css
/* Bad — keyframe animation for interactive element */
.drawer.open {
  animation: slideIn 200ms ease-out forwards;
}

/* Closing mid-animation snaps or restarts — feels broken */
```

**Rule:** Always prefer CSS transitions for interactive elements. Reserve keyframes for one-shot sequences.

## Enter Animations: Split and Stagger

Use this pattern for infrequent staged entrances where sequence helps communicate hierarchy, such as the first load of a page hero, success state, or empty state. Break a large container into semantic chunks and animate each individually. Do not stagger routine interactions such as row hovers, keystrokes, or repeated tab changes.

### Step by Step

1. **Split** into logical groups (title, description, buttons)
2. **Stagger** with ~100ms delay between groups
3. **For titles**, consider splitting into individual words with ~80ms stagger
4. **Combine** `opacity`, `blur`, and `translateY` for the enter effect

### Code Example

```tsx
// Motion (Framer Motion): staggered enter with reduced-motion guard
import { motion, useReducedMotion } from "motion/react";

function PageHeader() {
  const reduced = useReducedMotion();
  const itemVariants = {
    hidden: { opacity: 0, y: 12, filter: "blur(4px)" },
    visible: { opacity: 1, y: 0, filter: "blur(0px)" },
  };

  return (
    <motion.div
      initial={reduced ? false : "hidden"}
      animate="visible"
      variants={{
        visible: { transition: { staggerChildren: reduced ? 0 : 0.1 } },
      }}
    >
      <motion.h1 variants={itemVariants}>Welcome</motion.h1>

      <motion.p variants={itemVariants}>A description of the page.</motion.p>

      <motion.div variants={itemVariants}>
        <Button>Get started</Button>
      </motion.div>
    </motion.div>
  );
}
```

### CSS-Only Stagger

```css
.stagger-item {
  opacity: 0;
  transform: translateY(12px);
  filter: blur(4px);
  animation: fadeInUp 400ms ease-out forwards;
}

.stagger-item:nth-child(1) { animation-delay: 0ms; }
.stagger-item:nth-child(2) { animation-delay: 100ms; }
.stagger-item:nth-child(3) { animation-delay: 200ms; }

@keyframes fadeInUp {
  to {
    opacity: 1;
    transform: translateY(0);
    filter: blur(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .stagger-item {
    opacity: 1;
    transform: none;
    filter: none;
    animation: none;
  }
}
```

Reset `opacity: 1` (along with `transform: none` and `filter: none`) inside `@media (prefers-reduced-motion: reduce)` whenever an entrance starts at `opacity: 0`: stopping the keyframe without resetting `opacity` leaves the content invisible.

## Exit Animations

Exit animations should be softer and less attention-grabbing than enter animations. The user's focus is moving to the next thing — don't fight for attention.

### Subtle Exit (Recommended)

```tsx
// Small fixed translateY indicates direction without drama; honor reduced motion
const reduced = useReducedMotion();

<motion.div
  exit={
    reduced
      ? { opacity: 0, transition: { duration: 0 } }
      : {
          opacity: 0,
          y: -12,
          filter: "blur(4px)",
          transition: { duration: 0.15, ease: "easeOut" },
        }
  }
>
  {content}
</motion.div>
```

### Full Exit (When Context Matters)

```tsx
// Slide fully out when spatial context matters (card returning to a list, drawer closing)
const reduced = useReducedMotion();

<motion.div
  exit={
    reduced
      ? { opacity: 0, transition: { duration: 0 } }
      : {
          opacity: 0,
          x: "-100%",
          transition: { duration: 0.2, ease: "easeOut" },
        }
  }
>
  {content}
</motion.div>
```

### Good vs. Bad

```css
/* Good: subtle exit with reduced-motion guard */
.item-exit {
  opacity: 0;
  transform: translateY(-12px);
  transition: opacity 150ms ease-out, transform 150ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .item-exit {
    transform: none;
    transition: none;
  }
}
```

```css
/* Bad: dramatic exit that steals focus */
.item-exit {
  opacity: 0;
  transform: translateY(-100%) scale(0.5);
  transition: all 400ms ease-out;
}
```

```css
/* Sometimes correct: remove immediately when motion adds no context */
.item-exit {
  display: none;
}
```

**Key points:**
- Use a small fixed `translateY` (e.g., `-12px`) instead of the full container height
- Keep some directional movement to indicate where the element went
- Exit duration should be shorter than enter duration (150ms vs 300ms)
- Use a subtle exit when it preserves spatial context. Remove immediately when motion adds no information, the interaction repeats frequently, or reduced motion is requested.

## Contextual Icon Animations

When icons appear or disappear contextually (on hover, on state change), animate them with `opacity`, `scale`, and `blur` rather than just toggling visibility.

### Motion Example

This example uses the `motion` package. If the project instead has `framer-motion`, import the same APIs from `"framer-motion"`; never mix an installed package with the other package's import path.

```tsx
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

function IconButton({ isActive, icon: Icon }) {
  const reduced = useReducedMotion();

  return (
    <button type="button">
      <AnimatePresence mode="popLayout">
        <motion.span
          key={isActive ? "active" : "inactive"}
          initial={reduced ? { opacity: 1 } : { opacity: 0, scale: 0.25, filter: "blur(4px)" }}
          animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.25, filter: "blur(4px)" }}
          transition={
            reduced ? { duration: 0 } : { type: "spring", duration: 0.3, bounce: 0 }
          }
        >
          <Icon />
        </motion.span>
      </AnimatePresence>
    </button>
  );
}
```

### CSS Transition Approach (No Motion)

If the project doesn't use Motion (Framer Motion), keep both icons in the DOM and cross-fade them with CSS transitions. Because neither icon unmounts, both enter and exit animate smoothly.

The trick: one icon is absolutely positioned on top of the other. Toggling state cross-fades them: the entering icon scales up from `0.25` while the exiting icon scales down to `0.25`, both with opacity and blur.

```tsx
function IconButton({ isActive, ActiveIcon, InactiveIcon }) {
  return (
    <button type="button">
      <div className="relative">
        <div
          className={cn(
            "absolute inset-0 flex items-center justify-center",
            "motion-safe:transition-[opacity,filter,scale] motion-safe:duration-300",
            "motion-safe:ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none",
            isActive
              ? "scale-100 opacity-100 blur-0"
              : "scale-[0.25] opacity-0 blur-[4px] motion-reduce:scale-100 motion-reduce:blur-none"
          )}
        >
          <ActiveIcon />
        </div>
        <div
          className={cn(
            "motion-safe:transition-[opacity,filter,scale] motion-safe:duration-300",
            "motion-safe:ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none",
            isActive
              ? "scale-[0.25] opacity-0 blur-[4px] motion-reduce:scale-100 motion-reduce:blur-none"
              : "scale-100 opacity-100 blur-0"
          )}
        >
          <InactiveIcon />
        </div>
      </div>
    </button>
  );
}
```

The non-absolute icon (InactiveIcon) defines the layout size. The absolute icon (ActiveIcon) overlays it without affecting flow.

### Choosing Between Motion and CSS

| | Motion (Framer Motion) | CSS transitions (both icons in DOM) |
| --- | --- | --- |
| **Enter animation** | Yes | Yes |
| **Exit animation** | Yes (via `AnimatePresence`) | Yes (cross-fade — icon never unmounts) |
| **Spring physics** | Yes | No — use `cubic-bezier(0.2, 0, 0, 1)` as approximation |
| **When to use** | Project already uses `motion` or `framer-motion` | No motion dependency, or keeping bundle small |

**Rule:** Check the project's `package.json`. Import from `"motion/react"` when `motion` is installed, or from `"framer-motion"` when `framer-motion` is installed. If both exist, follow the imports already used by the component or its nearest peers. If neither is present, use the CSS cross-fade pattern — don't add a dependency just for icon transitions.

### When to Animate Icons

| Animate | Don't animate |
| --- | --- |
| Icons that appear on hover (action buttons) | Static navigation icons |
| State change icons (play → pause, like → liked) | Decorative icons |
| Icons in contextual toolbars | Icons that are always visible |
| Loading/success state indicators | Icon labels (text next to icon) |

**Important:** use exactly the values of SKILL.md principle 7. Never use `scale: 0.5` or `0.6`, and never a `bounce` other than `0`.

## Scale on Press

A subtle scale-down on click gives buttons tactile feedback. Always use `scale(0.96)`. Never use a value smaller than `0.95` — anything below feels exaggerated. Use CSS transitions for interruptibility — if the user releases mid-press, it should smoothly return.

Not every button needs this. Add a `static` prop to your button component that disables the scale effect when the motion would be distracting.

### CSS Example

```css
.button {
  transition-property: scale;
  transition-duration: 150ms;
  transition-timing-function: ease-out;
}

.button:active {
  scale: 0.96;
}

@media (prefers-reduced-motion: reduce) {
  .button {
    transition: none;
  }
  .button:active {
    scale: 1;
  }
}
```

### Tailwind Example

```tsx
<button
  type="button"
  className="motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out motion-safe:active:scale-[0.96] motion-reduce:transition-none"
>
  Click me
</button>
```

### Motion Example

```tsx
const reduced = useReducedMotion();

<motion.button type="button" whileTap={reduced ? undefined : { scale: 0.96 }}>
  Click me
</motion.button>
```

### Static Prop Pattern

Extract the scale class into a variable and conditionally apply it based on a `static` prop:

```tsx
const tapScale = "motion-safe:active:not-disabled:scale-[0.96]";

function Button({ static: isStatic, className, children, ...props }) {
  return (
    <button
      type="button"
      className={cn(
        "motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out motion-reduce:transition-none",
        !isStatic && tapScale,
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

// Usage
<Button>Click me</Button>           {/* scales on press */}
<Button static>Submit</Button>       {/* no scale */}
```

## Skip Animation on Page Load

Use `initial={false}` on `AnimatePresence` to prevent enter animations from firing on first render. Elements that are already in their default state shouldn't animate in on page load, only on subsequent state changes.

### When It Works

```tsx
// Good: icon skips mount animation, animates on state change, and honors reduced motion
const reduced = useReducedMotion();

<AnimatePresence initial={false} mode="popLayout">
  <motion.span
    key={isActive ? "active" : "inactive"}
    initial={reduced ? { opacity: 1 } : { opacity: 0, scale: 0.25, filter: "blur(4px)" }}
    animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
    exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.25, filter: "blur(4px)" }}
    transition={reduced ? { duration: 0 } : { type: "spring", duration: 0.3, bounce: 0 }}
  >
    <Icon />
  </motion.span>
</AnimatePresence>
```

Works well for: icon swaps, toggles, tabs, segmented controls — anything that has a default state on page load.

### When It Breaks

Don't use `initial={false}` when the component relies on its `initial` prop to set up a first-time enter animation, like a staggered page hero or a loading state. In those cases, removing the initial animation skips the entire entrance.

```tsx
// Bad — initial={false} would skip the staggered page enter entirely
<AnimatePresence initial={false}>
  <motion.div initial="hidden" animate="visible" variants={...}>
    ...
  </motion.div>
</AnimatePresence>
```

Verify the component still looks right on a full page refresh before applying this.

## Motion Restraint

Motion is a budget, not a garnish:

- **No custom animation on high-frequency interactions.** Repeated interactions get instant feedback or a minimal `opacity` or `background-color` transition at ≤150ms.
- **Motion is never the only feedback channel.** Every animated state change also needs a static cue such as color, icon, or label.
- **Brief and precise beats prominent.** If a shorter, smaller animation communicates the same thing, use it.
- **Honor reduced-motion preferences.** Preserve the static cue and remove unnecessary movement per [`skill://accessibility/SKILL.md#prefers-reduced-motion-the-guard-every-animation-needs`](skill://accessibility/SKILL.md#prefers-reduced-motion-the-guard-every-animation-needs).

```css
/* Good: high-frequency hover gets a minimal transition with reduced-motion guard */
.row:hover {
  background-color: var(--surface-hover);
  transition: background-color 100ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .row:hover {
    transition: none;
  }
}

/* Bad: every hover replays a full entrance */
.row:hover .row-icon {
  animation: bounceIn 500ms;
}
```
