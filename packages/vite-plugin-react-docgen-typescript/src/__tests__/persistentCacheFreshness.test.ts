import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Parser } from "react-docgen-typescript";
import { describe, expect, it, vi } from "vitest";
import { createLegacyBackendFactory } from "../docgen/legacyBackend";
import { normalizeBoundaryPath } from "../docgen/pathIdentity";
import { createPlugin } from "../plugin";
import type { Options } from "../utils/options";
import { runTransformHook } from "./support/pluginHooks";

describe.each(["legacy", "project-service"] as const)(
  "persistent project membership in %s",
  (docgenMode) => {
    it("tracks transitive symlink imports by physical path on disk and during HMR", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "vite-rdt-linked-"));
      const shared = path.join(root, "shared");
      const props = path.join(shared, "props.ts");
      const component = path.join(root, "src/Button.tsx");
      const source =
        'import type { Props } from "./shared"; export const Button = (_props: Props) => null;';
      const writeProps = (name: string) => {
        const updated = `export interface Props { ${name}: string }`;
        writeFileSync(props, updated);
        return updated;
      };
      const options: Options = { docgenMode, fileSystemCache: true };
      const factory = createLegacyBackendFactory(options);
      const plugins: ReturnType<typeof createPlugin>[] = [];
      const context = { addWatchFile: vi.fn(), warn: vi.fn() };
      const start = async () => {
        const plugin = createPlugin(options, factory);
        plugins.push(plugin);
        // @ts-expect-error Focused harness supplies the resolved fields used.
        await plugin.configResolved?.({ root, command: "serve" });
        return plugin;
      };
      const transform = async (plugin: ReturnType<typeof createPlugin>) => {
        const result = await runTransformHook(
          plugin,
          context,
          source,
          component,
        );
        if (!result || typeof result === "string")
          throw new Error("Expected transformed component");
        return result.code;
      };
      try {
        mkdirSync(shared);
        mkdirSync(path.dirname(component));
        symlinkSync(
          shared,
          path.join(root, "src/shared"),
          process.platform === "win32" ? "junction" : "dir",
        );
        writeFileSync(
          path.join(root, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              jsx: "preserve",
              module: "ESNext",
              moduleResolution: "Bundler",
              types: [],
            },
            include: ["src"],
          }),
        );
        writeFileSync(component, source);
        writeFileSync(
          path.join(shared, "index.ts"),
          'export type { Props } from "./props";',
        );
        writeProps("label");
        const seed = await start();
        expect(await transform(seed)).toContain('"label":{');
        expect(context.addWatchFile).toHaveBeenCalledWith(
          normalizeBoundaryPath(props).replaceAll("\\", "/"),
        );
        if (typeof seed.closeBundle === "function")
          await seed.closeBundle.call({} as never);
        writeProps("caption");
        const warm = await start();
        expect(await transform(warm)).toContain('"caption":{');
        const updated = writeProps("title");
        if (typeof warm.hotUpdate !== "function")
          throw new Error("Expected hotUpdate");
        await warm.hotUpdate.call(
          {
            ...context,
            environment: { moduleGraph: { getModulesByFile: () => undefined } },
          } as never,
          {
            file: props,
            modules: [],
            read: () => updated,
            timestamp: 1,
            type: "update",
          } as never,
        );
        expect(await transform(warm)).toContain('"title":{');
        expect(await transform(await start())).toContain('"title":{');
        expect(context.warn).not.toHaveBeenCalled();
      } finally {
        for (const plugin of plugins)
          if (typeof plugin.closeBundle === "function")
            await plugin.closeBundle.call({} as never);
        rmSync(root, { force: true, recursive: true });
      }
    }, 30_000);

    it("tracks aliased missing candidates restored from disk by physical identity", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "vite-rdt-cache-alias-"));
      const projectRoot = path.join(root, "project");
      const aliasRoot = path.join(root, "alias");
      const component = path.join(projectRoot, "Component.tsx");
      const unrelated = path.join(projectRoot, "Unrelated.tsx");
      const missing = path.join(projectRoot, "missing.ts");
      const source =
        "import type { Props } from './missing'; export const Component = (_props: Props) => null;";
      const cacheRoot = path.join(root, ".cache");
      mkdirSync(projectRoot);
      symlinkSync(
        projectRoot,
        aliasRoot,
        process.platform === "win32" ? "junction" : "dir",
      );
      writeFileSync(component, source);
      writeFileSync(unrelated, "export const Unrelated = () => null;");
      writeFileSync(
        path.join(projectRoot, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { jsx: "preserve", types: [] },
          include: ["*.ts", "*.tsx"],
        }),
      );
      const hit = vi.fn();
      const analyze = vi.fn();
      const plugins: ReturnType<typeof createPlugin>[] = [];
      const context = { addWatchFile: vi.fn(), warn: vi.fn() };
      const create = async (cache: boolean) => {
        const options: Options = {
          docgenMode,
          tsconfigPath: "tsconfig.json",
          fileSystemCache: cache ? { directory: cacheRoot } : false,
        };
        const factory = createLegacyBackendFactory(options);
        const plugin = createPlugin(options, {
          ...factory,
          async create(input) {
            const backend = await factory.create(input);
            const originalAnalyze = backend.analyze;
            backend.analyze = (input) => {
              analyze();
              return originalAnalyze(input);
            };
            const recordHit = backend.recordCacheHit;
            backend.recordCacheHit = (input) => {
              hit(input);
              recordHit(input);
            };
            return backend;
          },
        });
        plugins.push(plugin);
        // @ts-expect-error Focused harness supplies the resolved fields used.
        await plugin.configResolved?.({ command: "serve", root: projectRoot });
        return plugin;
      };
      const transform = (
        plugin: ReturnType<typeof createPlugin>,
        file = component,
      ) =>
        runTransformHook(
          plugin,
          context as never,
          readFileSync(file, "utf8"),
          file,
        );
      try {
        const seed = await create(true);
        const initial = await transform(seed);
        const initialUnrelated = await transform(seed, unrelated);
        if (typeof seed.closeBundle === "function")
          await seed.closeBundle.call({} as never);
        const cacheDir = path.join(cacheRoot, readdirSync(cacheRoot)[0]);
        const entryName = readdirSync(cacheDir).find(
          (file) =>
            JSON.parse(readFileSync(path.join(cacheDir, file), "utf8")).proof
              .componentFile === normalizeBoundaryPath(component),
        );
        if (!entryName) throw new Error("Expected the component cache entry");
        const entryPath = path.join(cacheDir, entryName);
        const entry = JSON.parse(readFileSync(entryPath, "utf8"));
        expect(entry.unresolvedDependencies).toContain(
          normalizeBoundaryPath(missing),
        );
        entry.unresolvedDependencies = entry.unresolvedDependencies.map(
          (file: string) =>
            path.join(aliasRoot, path.relative(projectRoot, file)),
        );
        writeFileSync(entryPath, JSON.stringify(entry));

        analyze.mockClear();
        const warm = await create(true);
        expect(await transform(warm)).toEqual(initial);
        expect(await transform(warm, unrelated)).toEqual(initialUnrelated);
        expect(analyze).not.toHaveBeenCalled();
        expect(hit).toHaveBeenCalledWith({
          cache: "persistent",
          fileName: normalizeBoundaryPath(component),
        });

        const addedSource = "export interface Props { added: boolean }";
        writeFileSync(missing, addedSource);
        const module = { file: component, id: component, url: component };
        const unrelatedModule = {
          file: unrelated,
          id: unrelated,
          url: unrelated,
        };
        const modulesByFile = new Map([
          [normalizeBoundaryPath(component), new Set([module])],
          [normalizeBoundaryPath(unrelated), new Set([unrelatedModule])],
        ]);
        const moduleGraph = {
          getModulesByFile: (file: string) =>
            modulesByFile.get(normalizeBoundaryPath(file)),
        };
        if (typeof warm.hotUpdate !== "function")
          throw new Error("Expected the environment HMR hook");
        expect(
          await warm.hotUpdate.call(
            { ...context, environment: { moduleGraph } } as never,
            {
              file: missing,
              modules: [],
              read: () => addedSource,
              timestamp: 1,
              type: "create",
            } as never,
          ),
        ).toEqual([module]);
        const updated = await transform(warm);
        expect(updated).toEqual(await transform(await create(false)));
        expect(updated).toEqual({
          code: expect.stringContaining('"added"'),
          map: null,
        });
        expect(context.warn).not.toHaveBeenCalled();
      } finally {
        for (const plugin of plugins)
          if (typeof plugin.closeBundle === "function")
            await plugin.closeBundle.call({} as never);
        rmSync(root, { recursive: true, force: true });
      }
    }, 30_000);

    it.each([
      "global",
      "augmentation",
      "type-root",
      "module-to-global",
      "missing-baseline",
      "malformed-baseline",
      "noncanonical-baseline",
      "unsupported-validation",
      "unchanged",
    ])(
      "validates %s against a fresh same-path analysis",
      async (kind) => {
        const root = mkdtempSync(path.join(tmpdir(), "vite-rdt-freshness-"));
        const component = path.join(root, "src/Component.tsx");
        const global =
          kind === "global" ||
          kind === "type-root" ||
          kind === "module-to-global";
        mkdirSync(path.dirname(component), { recursive: true });
        writeFileSync(
          path.join(root, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              jsx: "preserve",
              module: "ESNext",
              moduleResolution: "Bundler",
              types: [],
              ...(kind === "type-root"
                ? { types: ["added"], typeRoots: ["./type-roots"] }
                : {}),
            },
            include: ["src/**/*"],
          }),
        );
        writeFileSync(
          component,
          `${global ? "" : "import type { Props } from './types';\n"}export const Component = (_props: ${global ? "GlobalProps" : "Props"}) => null;\n`,
        );
        writeFileSync(
          path.join(root, "src/types.ts"),
          "export interface Props { label: string }\n",
        );
        writeFileSync(
          path.join(root, "src/globals.d.ts"),
          "interface GlobalProps { label: string }\n",
        );
        writeFileSync(path.join(root, "src/unrelated.d.ts"), "export {};\n");
        const analyze = vi.fn();
        const extract = vi.spyOn(Parser.prototype, "getComponentInfo");
        const hit = vi.fn();
        const initialized = vi.fn();
        const validated = vi.fn();
        const transform = async (cache: boolean) => {
          const options: Options = {
            docgenMode,
            tsconfigPath: "tsconfig.json",
            include: ["src/**/*.tsx"],
            exclude: [],
            fileSystemCache: cache
              ? { directory: path.join(root, ".cache") }
              : false,
          };
          const factory = createLegacyBackendFactory(options);
          const plugin = createPlugin(options, {
            ...factory,
            async create(context) {
              const backend = await factory.create(context);
              const original = backend.analyze;
              backend.analyze = async (input) => {
                analyze();
                return original(input);
              };
              const originalInitialize = backend.initialize;
              backend.initialize = async () => {
                const state = await originalInitialize();
                initialized(state);
                return state;
              };
              const prepare = backend.prepareCacheValidation;
              backend.prepareCacheValidation =
                kind === "unsupported-validation"
                  ? undefined
                  : async (input) => {
                      const state = await prepare?.(input);
                      validated(state);
                      return state;
                    };
              const recordHit = backend.recordCacheHit;
              backend.recordCacheHit = (input) => {
                hit(input);
                recordHit(input);
              };
              return backend;
            },
          });
          try {
            // @ts-expect-error Focused harness supplies the fields used by the plugin.
            await plugin.configResolved?.({ command: "serve", root });
            const result = await runTransformHook(
              plugin,
              {
                addWatchFile: vi.fn(),
                warn: (message: string) => {
                  throw new Error(message);
                },
              } as never,
              readFileSync(component, "utf8"),
              component,
            );
            return typeof result === "object" && result ? result.code : result;
          } finally {
            if (typeof plugin.closeBundle === "function")
              await plugin.closeBundle.call({} as never);
          }
        };
        try {
          const seed = await transform(true);
          expect(seed).toContain('"label"');
          if (kind === "global")
            writeFileSync(
              path.join(root, "src/added.d.ts"),
              "interface GlobalProps { added: boolean }\n",
            );
          if (kind === "augmentation")
            writeFileSync(
              path.join(root, "src/added.d.ts"),
              "import './types';\ndeclare module './types' { interface Props { added: boolean } }\nexport {};\n",
            );
          if (kind === "module-to-global")
            writeFileSync(
              path.join(root, "src/unrelated.d.ts"),
              "interface GlobalProps { added: boolean }\n",
            );
          if (kind === "type-root") {
            mkdirSync(path.join(root, "type-roots/added"), { recursive: true });
            writeFileSync(
              path.join(root, "type-roots/added/index.d.ts"),
              "interface GlobalProps { added: boolean }\n",
            );
          }
          if (kind.endsWith("baseline")) {
            const cacheDir = path.join(
              root,
              ".cache",
              readdirSync(path.join(root, ".cache"))[0],
            );
            const entryPath = path.join(cacheDir, readdirSync(cacheDir)[0]);
            const entry = JSON.parse(readFileSync(entryPath, "utf8"));
            if (kind === "missing-baseline") delete entry.proof.trackedFiles;
            if (kind === "malformed-baseline")
              entry.proof.trackedFiles = [null];
            if (kind === "noncanonical-baseline")
              entry.proof.trackedFiles.reverse();
            writeFileSync(entryPath, JSON.stringify(entry));
          }
          analyze.mockClear();
          extract.mockClear();
          initialized.mockClear();
          const cached = await transform(true);
          if (kind === "unchanged") {
            expect(analyze).not.toHaveBeenCalled();
            expect(extract).not.toHaveBeenCalled();
            expect(hit).toHaveBeenCalledWith({
              cache: "persistent",
              fileName: component,
            });
          } else {
            expect(analyze).toHaveBeenCalledTimes(1);
          }
          if (kind === "type-root" && docgenMode === "project-service") {
            const added = path.join(root, "type-roots/added/index.d.ts");
            expect(initialized.mock.calls[0][0].trackedFiles).not.toContain(
              added,
            );
            expect(validated.mock.calls[0][0].project.trackedFiles).toContain(
              added,
            );
          }
          const oracle = await transform(false);
          if (
            [
              "global",
              "augmentation",
              "type-root",
              "module-to-global",
            ].includes(kind)
          )
            expect(oracle).toContain('"added"');
          expect(cached).toEqual(oracle);
        } finally {
          extract.mockRestore();
          rmSync(root, { recursive: true, force: true });
        }
      },
      30_000,
    );
  },
);
