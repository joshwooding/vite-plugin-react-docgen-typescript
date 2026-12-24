import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDefaultBackendFactory } from "../docgen/defaultBackend";
import { normalizeBoundaryPath } from "../docgen/pathIdentity";
import { runTransformHook } from "./support/pluginHooks";

// Resolve the plugin's peer checks against the real TS 7 alias in this workspace.
vi.mock("node:module", async (importOriginal) => {
  const module = await importOriginal<typeof import("node:module")>();
  return {
    ...module,
    createRequire(url: string) {
      const require = module.createRequire(url);
      const peer = (id: string) => id.replace(/^typescript\//, "typescript71/");
      return Object.assign((id: string) => require(peer(id)), {
        resolve: (id: string) => require.resolve(peer(id)),
      });
    },
  };
});

it.each([
  [false, "typescript/native"],
  [{ enabled: false, directory: "cache" }, "typescript/native"],
  [true, "react-docgen-typescript/legacy"],
  [{}, "react-docgen-typescript/legacy"],
  [{ enabled: true }, "react-docgen-typescript/legacy"],
] as const)(
  "selects the backend for fileSystemCache %j",
  (fileSystemCache, expected) => {
    const factory = createDefaultBackendFactory({ fileSystemCache });
    expect(factory.describe({ rootDir: process.cwd() }).id).toBe(expected);
  },
);

it.each([
  {
    name: "an imported primitive",
    source:
      'import type { Size } from "./types"; export const Button = (_: { size: Size }) => null;',
    before: '"type":{"name":"string"}',
    after: '"type":{"name":"number"}',
  },
  {
    name: "a re-exported optional union",
    source:
      'import type { Tone } from "./public"; export const Button = (_: { tone?: Tone }) => null;',
    watched: ["public.ts"],
    before: "blue",
    after: "green",
  },
  {
    name: "an imported value in a type query",
    source:
      'import type { sizes } from "./types"; export const Button = (_: { size: typeof sizes[number] }) => null;',
    before: "small",
    after: "large",
  },
  {
    name: "an inherited generic argument",
    source: `import type { Size } from "./types";
interface Base<T> { size: T }
interface Shared extends Base<Size> {}
interface Props extends Shared {}
export const Button = (_: Props) => null;`,
    before: '"type":{"name":"string"}',
    after: '"type":{"name":"number"}',
  },
  {
    name: "a redirected wildcard re-export",
    source:
      'import type { Size } from "./bridge"; export const Button = (_: { size: Size }) => null;',
    edit: "bridge.ts",
    watched: ["bridge.ts"],
    before: '"type":{"name":"string"}',
    after: '"type":{"name":"number"}',
  },
  {
    name: "a redirected intermediate wildcard re-export",
    source:
      'import type { Size as Width } from "./barrel"; export const Button = (_: { size: Width }) => null;',
    edit: "bridge.ts",
    watched: ["barrel.ts", "bridge.ts"],
    before: '"type":{"name":"string"}',
    after: '"type":{"name":"number"}',
  },
])(
  "refreshes $name on TypeScript 7",
  async ({ source, before, after, edit = "types.ts", watched = [] }) => {
    const root = normalizeBoundaryPath(
      mkdtempSync(path.join(tmpdir(), "vite-rdt-alias-")),
    );
    const component = path.join(root, "Button.tsx");
    const editedFile = path.join(root, edit);
    writeFileSync(component, source);
    writeFileSync(
      path.join(root, "types.ts"),
      'export type Size = string; export type Tone = "red" | "blue"; export const sizes = ["small", "medium"] as const;',
    );
    writeFileSync(
      path.join(root, "public.ts"),
      'export type { Size, Tone } from "./types";',
    );
    writeFileSync(path.join(root, "bridge.ts"), 'export * from "./types";');
    writeFileSync(
      path.join(root, "barrel.ts"),
      'export * from "./bridge"; export * from "./other";',
    );
    writeFileSync(path.join(root, "other.ts"), "export type Other = boolean;");
    writeFileSync(
      path.join(root, "replacement.ts"),
      "export type Size = number;",
    );
    writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          types: [],
          module: "ESNext",
          moduleResolution: "Bundler",
          jsx: "preserve",
        },
      }),
    );
    const config = {
      shouldExtractValuesFromUnion: true,
      shouldRemoveUndefinedFromOptional: true,
    };
    const context = {
      warn: vi.fn(),
      addWatchFile: vi.fn(),
      environment: {
        moduleGraph: { getModulesByFile: (id: string) => new Set([{ id }]) },
      },
    };
    vi.stubEnv("VITE_RDT_NATIVE_TYPESCRIPT_PACKAGE", "typescript71");
    vi.resetModules();
    const { default: createPlugin } = await import("../index");
    const plugin = createPlugin(config);
    const transform = async () => {
      const result = await runTransformHook(plugin, context, source, component);
      if (!result || typeof result === "string")
        throw new Error("Expected docgen metadata");
      return result.code;
    };
    try {
      if (
        typeof plugin.configResolved !== "function" ||
        typeof plugin.hotUpdate !== "function"
      )
        throw new Error("Missing plugin hooks");
      await plugin.configResolved.call(
        context as never,
        { command: "serve", root } as never,
      );
      expect(await transform()).toContain(before);
      for (const file of ["types.ts", ...watched]) {
        expect(context.addWatchFile).toHaveBeenCalledWith(
          path.join(root, file).replaceAll("\\", "/"),
        );
      }
      expect(context.addWatchFile).not.toHaveBeenCalledWith(
        path.join(root, "other.ts").replaceAll("\\", "/"),
      );

      const change =
        edit === "bridge.ts"
          ? 'export * from "./replacement";'
          : 'export type Size = number; export type Tone = "red" | "green"; export const sizes = ["large", "medium"] as const;';
      writeFileSync(editedFile, change);
      const modules = await plugin.hotUpdate.call(
        context as never,
        {
          file: editedFile,
          modules: [],
          timestamp: 1,
          type: "update",
          read: () => change,
        } as never,
      );
      expect(modules).toEqual([{ id: component }]);
      const updated = await transform();
      expect(updated).toContain(after);
      expect(updated).not.toContain(before);
      expect(context.warn).not.toHaveBeenCalled();
    } finally {
      if (typeof plugin.closeBundle === "function")
        await plugin.closeBundle.call(context as never);
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(root, { force: true, recursive: true });
    }
  },
);
