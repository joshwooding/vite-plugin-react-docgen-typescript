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
    annotation: "size: Size",
    from: "./types",
    before: '"type":{"name":"string"}',
    after: '"type":{"name":"number"}',
  },
  {
    name: "a re-exported optional union",
    annotation: "tone?: Tone",
    from: "./public",
    before: "blue",
    after: "green",
  },
])(
  "refreshes $name on TypeScript 7",
  async ({ annotation, from, before, after }) => {
    const root = normalizeBoundaryPath(
      mkdtempSync(path.join(tmpdir(), "vite-rdt-alias-")),
    );
    const component = path.join(root, "Button.tsx");
    const types = path.join(root, "types.ts");
    const source = `import type { Size, Tone } from "${from}";
export const Button = (_: { ${annotation} }) => null;`;
    writeFileSync(component, source);
    writeFileSync(
      types,
      'export type Size = string; export type Tone = "red" | "blue";',
    );
    writeFileSync(
      path.join(root, "public.ts"),
      'export type { Size, Tone } from "./types";',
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
      expect(context.addWatchFile).toHaveBeenCalledWith(
        types.replaceAll("\\", "/"),
      );
      if (from === "./public") {
        expect(context.addWatchFile).toHaveBeenCalledWith(
          path.join(root, "public.ts").replaceAll("\\", "/"),
        );
      }

      const change =
        'export type Size = number; export type Tone = "red" | "green";';
      writeFileSync(types, change);
      const modules = await plugin.hotUpdate.call(
        context as never,
        {
          file: types,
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
