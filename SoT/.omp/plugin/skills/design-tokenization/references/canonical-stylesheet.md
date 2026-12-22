# Canonical Stylesheet Anatomy

Reference example of the single canonical stylesheet the design-tokenization skill assumes. One file per project — no per-route or per-renderer divergence. Both `:root` and `.dark` define every token.

```css
/* src/styles/index.css (or src/shared/styles/index.css) */
@import "tailwindcss";

@source "../components";
@source "../app";
@source "../shared";        /* dirs v4's auto-detection misses: gitignored, outside the scan base (cwd, or source() on @import) */

@custom-variant dark (&:is(.dark *));

:root {
  /* Semantic: intent, not appearance. Direct CSS color values for Tailwind v4 (@theme inline); every foreground/background text pair meets >= 4.5:1 WCAG AA contrast (tint borders are decorative non-text edges). */
  --background: hsl(0 0% 100%);
  --on-background: hsl(222 47% 11%);
  --primary: hsl(222 80% 50%);
  --on-primary: hsl(0 0% 100%);
  --destructive: hsl(0 74% 42%);
  --on-destructive: hsl(0 0% 100%);
  --destructive-tint: hsl(0 84% 95%);
  --on-destructive-tint: hsl(0 84% 30%);
  --destructive-tint-border: hsl(0 84% 85%); /* decorative low-contrast tint border, not a text pair */
  --success: hsl(142 76% 28%);
  --on-success: hsl(0 0% 100%);
  /* Brand: vendor-fixed hex directly in the canonical stylesheet, never used for app surfaces */
  --whatsapp: #25D366;
  --on-whatsapp: hsl(145 70% 10%);
  --stripe: #635BFF;
  --on-stripe: hsl(0 0% 100%);
}

.dark {
  /* Every :root token has a .dark counterpart: parity is the contract; every foreground/background text pair meets >= 4.5:1 WCAG AA contrast (tint borders are decorative non-text edges). */
  --background: hsl(222 47% 11%);
  --on-background: hsl(0 0% 96%);
  --primary: hsl(222 70% 60%);
  --on-primary: hsl(222 50% 10%);
  --destructive: hsl(0 72% 65%);
  --on-destructive: hsl(0 65% 10%);
  --destructive-tint: hsl(0 70% 18%);
  --on-destructive-tint: hsl(0 70% 80%);
  --destructive-tint-border: hsl(0 70% 30%); /* decorative low-contrast tint border, not a text pair */
  --success: hsl(142 60% 50%);
  --on-success: hsl(142 70% 10%);
  --whatsapp: #25D366;           /* same: vendor-fixed */
  --on-whatsapp: hsl(145 70% 10%);
  --stripe: #635BFF;             /* same: vendor-fixed */
  --on-stripe: hsl(0 0% 100%);
}

@theme inline {
  --color-background: var(--background);
  --color-on-background: var(--on-background);
  --color-primary: var(--primary);
  --color-on-primary: var(--on-primary);
  --color-destructive: var(--destructive);
  --color-on-destructive: var(--on-destructive);
  --color-destructive-tint: var(--destructive-tint);
  --color-on-destructive-tint: var(--on-destructive-tint);
  --color-destructive-tint-border: var(--destructive-tint-border);
  --color-success: var(--success);
  --color-on-success: var(--on-success);
  --color-whatsapp: var(--whatsapp);
  --color-on-whatsapp: var(--on-whatsapp);
  --color-stripe: var(--stripe);
  --color-on-stripe: var(--on-stripe);
}
```

## Activation

```ts
// theme-init.ts — imported as the FIRST line of the renderer entry, before React mounts
const stored = localStorage.getItem("theme");
const isDark = stored !== "light";  // default dark; only "light" string opts out
document.documentElement.classList.toggle("dark", isDark);
```

Default-mode choice (dark vs light) is project-specific. What's universal: read `localStorage` synchronously *before React mounts* to avoid the flash-of-wrong-theme.
