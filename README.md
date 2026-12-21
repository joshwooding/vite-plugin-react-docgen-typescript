# @joshwooding/vite-plugin-react-docgen-typescript

[![npm](https://img.shields.io/npm/v/@joshwooding/vite-plugin-react-docgen-typescript.svg)](https://www.npmjs.com/package/@joshwooding/vite-plugin-react-docgen-typescript)
[![Code style: Prettier](https://img.shields.io/badge/code_style-prettier-ff69b4.svg)](https://github.com/prettier/prettier)

> A vite plugin to inject react typescript docgen information

&nbsp;

### Usage

```ts
import reactDocgenTypescript from "@joshwooding/vite-plugin-react-docgen-typescript";

export default {
  plugins: [reactDocgenTypescript()],
};
```

### Options

Legacy and ProjectService modes support all parser options from
[react-docgen-typescript](https://github.com/styleguidist/react-docgen-typescript#parseroptions).
Native mode supports the common metadata and filtering options listed below;
its `componentNameResolver` receives a name-compatible symbol facade because
TypeScript 7 uses different compiler objects.

| Option                         | Type           | Description                                                                                                                                         | Default         |
|--------------------------------| -------------- |-----------------------------------------------------------------------------------------------------------------------------------------------------|-----------------|
| tsconfigPath                   | string         | Specify the location of the `tsconfig.json` to use.                                                                                                 | `null`          |
| compilerOptions                | object         | Specify compiler options. Cannot be used with `tsconfigPath`                                                                                        | `null`          |
| setDisplayName                 | boolean        | Set the components' display name. If you want to set display names yourself or are using another plugin to do this, you should disable this option. | `true`          |
| typePropName                   | string         | Name of the prop type field in inline metadata. On-demand queries require `type`.                                                                   | `type`          |
| exclude                        | string[]       | String globs to ignore and not generate docgen information for. (Great for ignoring large icon libraries)                                           | `["**/*.stories.tsx"]` |
| include                        | string[]       | String globs that select files for docgen information.                                                                                              | `["**/*.tsx"]` |
| fileSystemCache                | boolean/object | **Deprecated.** Persistent file-system cache. Remove this option or set it to `false`; existing boolean/object configurations still work.            | `false`         |
| docgenMode                     | `"legacy"`, `"project-service"`, or `"native"` | Selects the TypeScript project runtime. ProjectService is the recommended stable opt-in. Native mode requires TypeScript 7.1 or newer in the 7.x line.                                    | Automatic         |
| EXPERIMENTAL_useWatchProgram   | boolean        | **Deprecated.** Enables the legacy WatchProgram runtime. Migrate to `docgenMode: "project-service"`.                                 | `false`         |
| EXPERIMENTAL_useProjectService | boolean        | **Deprecated.** Enables ProjectService. Migrate to `docgenMode: "project-service"`.                                                  | `false`         |

When `fileSystemCache` is enabled without a custom directory, cache entries are stored in `node_modules/.cache/vite-plugin-react-docgen-typescript`.

Persistent cache hits avoid repeat docgen extraction, but startup still loads TypeScript and validates the target program's current project membership and recorded dependency contents. Newly included declarations or module augmentations therefore invalidate stale metadata. Identical-source in-memory hits remain inexpensive.

During development, the plugin registers existing external type dependencies with Vite's watcher. External type files that are absent at startup may not trigger a refresh when first created; restart the server to pick them up. This limitation also applies when the persistent cache is disabled.

### Migrating from disk persistence

`fileSystemCache` is deprecated. Remove it from your configuration while keeping
your other options, or set it to `false`:

```ts
// Before
reactDocgenTypescript({ fileSystemCache: true });

// After
reactDocgenTypescript();
```

In-memory transform caching and TypeScript program reuse continue. Existing
boolean and object configurations, including custom cache directories, still
work during deprecation; the default remains `false`.

A 60-run performance recheck found
insufficient startup benefit and slower edit processing in the two tested Windows
fixtures across both stable modes. Those results support simplifying disk
persistence; they do not establish a speedup for every consumer.

Removal is intended for a later breaking release, after at least one published
compatible release carrying this notice. No removal version or date is set.

### Watching a known external type directory

For an existing external directory that you own, you can opt into watching newly
created type files through Vite's shared watcher. Add this small local plugin to
`vite.config.ts` alongside docgen:

```ts
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath } from "vite";
import reactDocgenTypescript from "@joshwooding/vite-plugin-react-docgen-typescript";

const externalTypesDirectory = fileURLToPath(
  new URL("../shared-types/", import.meta.url),
);

export default defineConfig({
  plugins: [
    reactDocgenTypescript(),
    {
      name: "watch-external-types",
      apply: "serve",
      config() {
        if (!statSync(externalTypesDirectory).isDirectory()) {
          throw new Error("externalTypesDirectory must be an existing directory");
        }
      },
      configureServer(server) {
        server.watcher.add(normalizePath(externalTypesDirectory));
      },
    },
  ],
});
```

The path is relative to the configuration file, not `process.cwd()`. Create the
chosen directory before starting the server. A missing path or regular file
fails development configuration before the watcher starts; this validation does
not run for production builds. Keep the directory small: its contents are watched
recursively, subject to existing depth limits and symlink settings. Avoid choosing
a repository or filesystem root.

Your watcher settings still apply. `server.watch: null` disables this workaround,
and ignored directories or files remain ignored, including Vite's default
`node_modules` exclusion. If those settings are intentional, restart to pick up
new types. Changing `server.fs.allow` is unnecessary; it controls file serving,
not watcher registration. Vite owns the shared watcher's shutdown, so the local
plugin needs no custom cleanup hook.

Registration is asynchronous. This example covers changes after the directory
watch is established; it does not guarantee writes during registration or removal
and recreation of the directory itself. If the directory was absent, create it
and restart. Consumers without this explicit configuration retain the initially
missing external-file limitation described above.

### Runtime selection and migration

Omitting `docgenMode` uses the legacy builder on TypeScript 4.3–6 and native
docgen on stable TypeScript 7.1+ in the 7.x line, when the plugin can resolve the
stable native compiler entry points. No Vite configuration change is needed.
Explicit engine selections take precedence.

Legacy-only options (such as `compilerOptions`, `componentNameResolver`,
`customComponentTypes`, a callback `propFilter`, or an enabled `fileSystemCache`)
keep the legacy path. If you use those with TypeScript 7, keep a TypeScript 6 peer
for docgen or migrate the options before using native mode.

On TypeScript 4.3–6, the recommended stable opt-in for faster imported-type HMR is:

```ts
reactDocgenTypescript({
  docgenMode: "project-service",
});
```

ProjectService keeps the existing `react-docgen-typescript` parser while
providing fresh imported-type HMR without a separate TypeScript filesystem
watcher lifecycle. To migrate from either experimental option, replace:

```ts
// Before: either deprecated spelling
reactDocgenTypescript({ EXPERIMENTAL_useWatchProgram: true });
reactDocgenTypescript({ EXPERIMENTAL_useProjectService: true });

// After
reactDocgenTypescript({ docgenMode: "project-service" });
```

Both deprecated options remain functional for this release and warn once per
plugin instance. When both old flags are set, ProjectService retains its
existing precedence. Do not combine `docgenMode` with either experimental
option; that is a configuration error naming the conflicting options.

On TypeScript 4.3–6, use the legacy spelling to select the builder explicitly:

```ts
reactDocgenTypescript({
  docgenMode: "legacy",
});
```

TypeScript 7.1 users can also select the native backend explicitly:

```ts
reactDocgenTypescript({
  docgenMode: "native",
});
```

Native mode uses TypeScript's `typescript/sync` API directly and does
not load `react-docgen-typescript`. It currently targets function components,
including `forwardRef` and default exports. Stable TypeScript 7.1.2 is covered
by the packed-consumer CI lane.

### File selection

`include` and `exclude` accept arrays of string globs only; runtime `RegExp`
values and mixed arrays are rejected during configuration. Relative patterns
resolve from Vite's configured root rather than `process.cwd()`.

An explicit `include: []` disables docgen processing. An explicit `exclude: []`
removes the default `**/*.stories.tsx` exclusion. The default `**/*.tsx`
selection applies to TSX members of the configured root and its recursively
referenced TypeScript projects. Parent-directory patterns such as
`../ui/**/*.tsx` can narrow selection to a referenced package.

When a tsconfig is configured, its root files and project references remain the
membership boundary: patterns do not pull arbitrary files into the TypeScript
project. Nonmatching TypeScript roots and declaration files remain available
for type analysis without becoming docgen transform targets.

### Runtime compatibility

This plugin supports Node.js 20 and Node.js 22 or newer. Node.js 21 is not
supported. Its published Vite peer range remains Vite 3 through Vite 8; the
plugin's Node.js requirement is authoritative even when an older Vite release
historically supported an earlier Node.js version.

### TypeScript compatibility

Legacy and ProjectService modes support TypeScript `>=4.3 <7`. TypeScript 7 no
longer exports the legacy compiler API from the package root, so those modes
produce an early compatibility error when TypeScript 7 is installed.

Native mode supports stable TypeScript 7.1 through
`typescript/sync`, with a fallback to `typescript/unstable/sync` for older
prereleases. TypeScript 7.0 is not supported because it lacks the
program and temporary-file APIs required by this backend.

If a project needs the TypeScript 7 CLI alongside docgen, expose Microsoft's
TypeScript 6 compatibility package under the name `typescript` and install
TypeScript 7 under another alias:

```json
{
  "devDependencies": {
    "typescript": "npm:@typescript/typescript6@6.0.x",
    "typescript7": "npm:typescript@7.1.2"
  }
}
```

This keeps docgen on the TypeScript 6 compiler API; it does not make the plugin
use TypeScript 7. Yarn 4.13 applies an incompatible built-in patch to that
reverse alias, so Yarn users should install `typescript@6.0.x` under its normal
name instead and keep TypeScript 7 on the separate alias.

### Performance benchmarking

Repository contributors can compare the legacy and ProjectService backends on
a generated monorepo containing 188 components across seven TypeScript
projects:

```sh
yarn benchmark:backends:ci
```

The harness runs every backend in a fresh process, counterbalances execution
order, and measures cold extraction plus shared-type edits that invalidate
every component. Reports retain raw samples, p50/p95 latency, normalized output
parity, forced-GC heap, and aggregate process memory. CI runs the benchmark on
Linux and Windows and uploads the JSON report without enforcing a timing
threshold.

The same harness can compare two separately built revisions without loading
both plugins into one process:

```sh
node scripts/benchmark-backends.mjs \
  --plugin-entry ../trunk/packages/vite-plugin-react-docgen-typescript/dist/index.mjs \
  --label trunk \
  --compare-plugin-entry ../candidate/packages/vite-plugin-react-docgen-typescript/dist/index.mjs \
  --compare-label candidate \
  --modes projectService \
  --iterations 6 \
  --edits 50 \
  --require-parity
```

Use modes supported by both revisions for direct comparisons. Optional internal
phase timings are recorded when a plugin build exposes benchmark telemetry;
end-to-end latency, output parity, and process memory remain available for older
builds that do not.

TypeScript 7 contributors can additionally compare TypeScript 6 ProjectService
with the native backend on the representative design-system fixture:

```sh
yarn benchmark:native:ci
```

The benchmark counterbalances mode order, retains every measured run, and
reports cold transforms, memory-cache hits, backend re-analysis, and HMR
separately. Native timing also separates TypeScript server processing from API
transport overhead. CI runs the same comparison on Linux and Windows and
uploads the raw JSON result as a workflow artifact; timings are diagnostic and
do not currently enforce a release threshold.

To diagnose native API request amplification without affecting the normal CI
timings, add `--native-request-profile` when running
`scripts/benchmark-backends.mjs`. The resulting JSON separates physical
transport calls from logical requests carried inside TypeScript batch calls.

### Storybook browser benchmark

Run the Storybook 10/Vite playground benchmark with headless Chromium:

```sh
yarn exec playwright install chromium --only-shell
yarn benchmark:storybook --output .yarn/storybook-browser.json
```

It times dev launch to a visible Docs prop row, a shared-type save to updated
Docs, opening a second affected component, and static build separately. Both
Docs pages are primed before the edit. The script records Vite's browser
notification separately from the visible Docs update. It does not navigate
during the automatic-update window. If the row stays stale, the report marks
it as stale and measures an explicit refresh separately, never as HMR. By
default this window is five seconds (`--hmr-timeout-ms` to change it). A static
sample also verifies that the built Docs table renders.
Each run uses a scratch playground config, not the regular stories configuration.

The runner uses only native batch mode on builds without on-demand HMR. Once
supported, the default `--modes auto` also runs on-demand under the same
TypeScript, browser, and Storybook versions. To compare a separately built
candidate while retaining the working-tree batch baseline:

```sh
yarn benchmark:storybook --compare-plugin-entry ../candidate/packages/vite-plugin-react-docgen-typescript/dist/index.mjs \
  --modes on-demand --iterations 5 --output .yarn/storybook-browser.json
```

The benchmark uses its own pinned Storybook 10 and React 18 workspace so
results stay comparable when the playground upgrades. The playground uses
Storybook 11’s default server docgen and does not load this Vite plugin.

The GitHub **Storybook browser benchmark** workflow runs for relevant PRs
and pushes to `main`, and can be dispatched manually. It retains raw samples
by commit for 90 days and reports p50/p95 in the run summary. CI also runs
with `--require-automatic-docs`: it fails if the Docs table stays stale until
a manual refresh, while still saving the timing report. In-place updates and
automatic preview reloads are reported separately. Timing variation does not
fail CI. It covers the Vite bridge used here,
not Storybook 11's default server docgen.

### Opt-in: request metadata separately

Use `docgenActivation: "on-demand"` for Vite consumers that load metadata
explicitly rather than reading `Component.__docgenInfo`:

```ts
// vite.config.ts
reactDocgenTypescript({
  docgenActivation: "on-demand",
  tsconfigPath: "./tsconfig.json",
});
```

```ts
// Load props only when the documentation panel is opened.
const { default: components } = await import("./Button.tsx?react-docgen");
```

The query exports an array of component descriptions and props for that module.
Each prop uses the `type` field declared by `DocgenQueryResult`. In on-demand
mode, omit `typePropName` or set it to `"type"`. Other values cause a Vite
configuration error.

Regular imports are unchanged, and projects that never request a metadata
module do not initialize the docgen compiler. Dynamic imports defer extraction
in the dev server. Production builds resolve any imports reachable from the
entry points as part of the build, even when those imports are dynamic. No
precompute step or disk cache is needed.

The existing file-selection and TypeScript project boundaries apply. For a
referenced workspace package, include the package’s files and configure the
TypeScript project that references it. Use the existing inline mode for
consumers that depend on `__docgenInfo`; this option is not a drop-in
replacement for Storybook 11’s server docgen provider.

For TypeScript, put this in a project declaration file (for example
`vite-env.d.ts`), without top-level imports or exports:

```ts
declare module "*?react-docgen" {
  const docs: import("@joshwooding/vite-plugin-react-docgen-typescript").DocgenQueryResult;
  export default docs;
}
```
