# React docgen core (experimental)

A private workspace for extracting React component metadata without Vite.
The Vite adapter and core currently build the same native extractor source;
the public Vite package and its behavior are unchanged.

Run `yarn build:core` from the repo root, then invoke the built CLI from
the project being documented:

```sh
node /path/to/repo/packages/react-docgen-core/dist/cli.mjs \
  --project tsconfig.json src/Button.tsx src/Dialog.tsx
```

The consumer project needs TypeScript 7.1.2 or later in the 7.x line and a
`tsconfig.json` (or a config supplied with `--project`).
`--compiler` selects an installed package alias, for example `typescript71`
inside this monorepo. The CLI writes schema-versioned JSON to stdout, with
one success or error per requested TSX source, and exits nonzero on errors.
Use `--include-dependency-props` to show inherited props declared in packages.
Story files are excluded. The first slice accepts explicit files; it does
not yet discover stories, index re-exports, or publish a catalogue.

The Node API exposes `createDocgenSession`, `analyzeFiles`,
`notifyFileChanged` and `close`. Callers own watching. After persisting an
edit, notify the session and the next analysis reads the new revision.
Unrequested component files are not extracted. No npm package is published
from this workspace yet.

Next: reuse the session-level API in a docs adapter, add supply-side output
and consumer regression checks for real component libraries, then evaluate
a public-package release separately from the repo-name and migration decision.
