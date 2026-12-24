---
"@joshwooding/vite-plugin-react-docgen-typescript": patch
---

Keep docgen up to date during Vite watch builds, skip updates with empty includes, and respect referenced TypeScript projects' compiler settings and symlinked type dependencies.

On TypeScript 7, handle named default functions, discriminated union props, imported type aliases and inline display names. Disabling the disk cache with `{ enabled: false }` now preserves automatic native selection.
