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
import { build } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLegacyBackendFactory } from "../docgen/legacyBackend";
import {
  createNativeBackendFactory,
  type NativeBackendLoaders,
} from "../docgen/nativeBackend";
import { normalizeBoundaryPath } from "../docgen/pathIdentity";
import { createPlugin } from "../plugin";
import { resolveFileSelection } from "../utils/fileSelection";
import type {
  InternalBenchmarkAnalysisEvent,
  InternalBenchmarkControls,
  InternalBenchmarkPhaseEvent,
  Options,
} from "../utils/options";
import { backendParityCorpus } from "./support/backendParityCorpus";
import { runTransformHook } from "./support/pluginHooks";

const nativeLoaders: NativeBackendLoaders = {
  loadAst: () => import("typescript71/ast"),
  loadSync: () => import("typescript71/sync"),
};

const recordBatchSizes = (batchSizes: number[]): NativeBackendLoaders => ({
  loadAst: nativeLoaders.loadAst,
  async loadSync() {
    const sync = await nativeLoaders.loadSync();
    const API = new Proxy(sync.API, {
      construct(target, argumentsList) {
        const api = Reflect.construct(target, argumentsList) as object;
        const instrumentedApi = api as {
          batch(...requestGenerators: unknown[]): unknown;
        };
        const originalBatch = instrumentedApi.batch.bind(instrumentedApi);
        instrumentedApi.batch = (...requestGenerators) => {
          batchSizes.push(requestGenerators.length);
          return originalBatch(...requestGenerators);
        };
        return api;
      },
    });
    return { ...sync, API };
  },
});

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { force: true, recursive: true });
  }
});

const createFixture = (files: Readonly<Record<string, string>>) => {
  const root = mkdtempSync(path.join(tmpdir(), "vite-rdt-native-"));
  temporaryDirectories.push(root);
  for (const [relativePath, source] of Object.entries(files)) {
    const fileName = path.join(root, relativePath);
    mkdirSync(path.dirname(fileName), { recursive: true });
    writeFileSync(fileName, source);
  }
  const tsconfigPath = path.join(root, "tsconfig.json");
  writeFileSync(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        jsx: "preserve",
        module: "ESNext",
        moduleResolution: "Bundler",
        skipLibCheck: true,
        target: "ES2020",
      },
      files: Object.keys(files),
    }),
  );
  return { root, tsconfigPath };
};

const createBackend = async (
  fixture: ReturnType<typeof createFixture>,
  options: Options = {},
  loaders: NativeBackendLoaders = nativeLoaders,
) => {
  const config: Options = {
    ...options,
    docgenMode: "native",
    tsconfigPath: fixture.tsconfigPath,
  };
  return createNativeBackendFactory(config, loaders).create({
    rootDir: fixture.root,
    selection: resolveFileSelection(fixture.root, config),
  });
};

const normalizeFixtureValue = (value: unknown, root: string): unknown => {
  if (typeof value === "string") {
    return value
      .replaceAll("\\", "/")
      .replaceAll(root.replaceAll("\\", "/"), "<fixture>");
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeFixtureValue(item, root));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        normalizeFixtureValue(item, root),
      ]),
    );
  }
  return value;
};

describe("TypeScript 7 native backend", () => {
  it("loads stable TypeScript 7.1 through the default native loader", async () => {
    const source =
      "export const Component = (_props: { label: string }) => null;";
    const fixture = createFixture({ "Component.tsx": source });
    const config: Options = {
      docgenMode: "native",
      tsconfigPath: fixture.tsconfigPath,
    };
    vi.stubEnv("VITE_RDT_NATIVE_TYPESCRIPT_PACKAGE", "typescript71");
    vi.resetModules();
    try {
      const { createNativeBackendFactory: createFactory } = await import(
        "../docgen/nativeBackend"
      );
      const backend = await createFactory(config).create({
        rootDir: fixture.root,
        selection: resolveFileSelection(fixture.root, config),
      });
      try {
        const result = await backend.analyze({
          fileName: path.join(fixture.root, "Component.tsx"),
          revision: 1,
          source,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.components[0]?.props.label.type.name).toBe("string");
      } finally {
        await backend.dispose();
      }
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it.each([undefined, false, true])(
    "honors shouldSortUnions=%s",
    async (shouldSortUnions) => {
      const source =
        'interface Props { tone?: "z" | "a"; size: 2 | 10 }\nexport const Component = (_props: Props) => null;';
      const fixture = createFixture({ "Component.tsx": source });
      const backend = await createBackend(fixture, {
        shouldExtractValuesFromUnion: true,
        shouldRemoveUndefinedFromOptional: true,
        shouldSortUnions,
      });
      try {
        const result = await backend.analyze({
          fileName: path.join(fixture.root, "Component.tsx"),
          revision: 1,
          source,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.components[0]?.props.tone.type.value).toEqual(
          (shouldSortUnions ? ['"a"', '"z"'] : ['"z"', '"a"']).map((value) => ({
            value,
          })),
        );
        expect(result.components[0]?.props.size.type.value).toEqual(
          (shouldSortUnions ? ["10", "2"] : ["2", "10"]).map((value) => ({
            value,
          })),
        );
      } finally {
        await backend.dispose();
      }
    },
  );

  it.each([
    { linked: false, override: false, standalone: false },
    { linked: true, override: false, standalone: false },
    { linked: false, override: true, standalone: false },
    { linked: false, override: true, standalone: true },
  ])(
    "refreshes cached props after a package declaration edit %j",
    async ({ linked, override, standalone }) => {
      const source =
        'import type { Props } from "fixture-props";\nexport const Component = (_props: Props) => null;';
      const diskSource = override
        ? "export const Component = (_props: { value: string }) => null;"
        : source;
      const fixture = createFixture({ "Component.tsx": diskSource });
      const packagePath = path.join(fixture.root, "node_modules/fixture-props");
      const declarationRoot = linked
        ? path.join(fixture.root, "workspace-package")
        : packagePath;
      mkdirSync(declarationRoot, { recursive: true });
      const declarationPath = path.join(declarationRoot, "index.d.ts");
      writeFileSync(
        path.join(declarationRoot, "package.json"),
        JSON.stringify({ name: "fixture-props", types: "index.d.ts" }),
      );
      writeFileSync(
        declarationPath,
        "export interface Props { /** Original value. */ value: string }",
      );
      if (linked) {
        mkdirSync(path.dirname(packagePath), { recursive: true });
        symlinkSync(
          declarationRoot,
          packagePath,
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const analyses: InternalBenchmarkAnalysisEvent[] = [];
      const config: Options = {
        ...(standalone
          ? { compilerOptions: { jsx: 1, module: 99, moduleResolution: 100 } }
          : {}),
        docgenMode: "native",
        tsconfigPath: fixture.tsconfigPath,
        propFilter: () => true,
        __benchmark: { onAnalysis: (event) => analyses.push(event) },
      };
      const plugin = createPlugin(
        config,
        createNativeBackendFactory(config, nativeLoaders),
      );
      const context = {
        addWatchFile: vi.fn(),
        warn: vi.fn(),
        environment: { moduleGraph: { getModulesByFile() {} } },
      };
      const componentPath = path.join(fixture.root, "Component.tsx");
      try {
        if (typeof plugin.configResolved === "function")
          await plugin.configResolved.call(
            context as never,
            { command: "serve", root: fixture.root } as never,
          );
        const first = await runTransformHook(
          plugin,
          context as never,
          source,
          componentPath,
        );
        const initial = analyses.at(-1)?.result;
        expect(initial?.status).toBe("ok");
        if (initial?.status !== "ok") return;
        expect(initial.components[0]?.props.value.type.name).toBe("string");
        expect(initial.dependencies).toContain(
          normalizeBoundaryPath(declarationPath),
        );
        expect(initial.project.docgenFiles).toEqual([
          normalizeBoundaryPath(componentPath),
        ]);
        expect(context.addWatchFile).toHaveBeenCalledWith(
          normalizeBoundaryPath(declarationPath).replaceAll("\\", "/"),
        );
        expect(
          await runTransformHook(
            plugin,
            context as never,
            source,
            componentPath,
          ),
        ).toEqual(first);
        expect(analyses).toHaveLength(1);
        writeFileSync(
          declarationPath,
          "export interface Props { /** Updated value. */ value: number }",
        );
        if (typeof plugin.hotUpdate !== "function")
          throw new Error("Missing hotUpdate");
        await plugin.hotUpdate.call(
          context as never,
          {
            file: declarationPath,
            modules: [],
            timestamp: 1,
            type: "update",
          } as never,
        );
        expect(
          await runTransformHook(
            plugin,
            context as never,
            source,
            componentPath,
          ),
        ).not.toEqual(first);
        const updated = analyses.at(-1)?.result;
        expect(analyses).toHaveLength(2);
        expect(updated?.status).toBe("ok");
        if (updated?.status !== "ok") return;
        expect(updated.components[0]?.props.value.type.name).toBe("number");
        expect(context.warn).not.toHaveBeenCalled();
        expect(readFileSync(componentPath, "utf-8")).toBe(diskSource);
      } finally {
        if (typeof plugin.closeBundle === "function")
          await plugin.closeBundle.call(context as never);
      }
    },
  );

  it.each([
    'Component.defaultProps = { label: "value" } as Partial<Props>;',
    'Component.defaultProps = { label: "value" } satisfies Props;',
    'Component.defaultProps = ({ label: "value" } as const)!;',
    'if (true) { Component.defaultProps = { label: "value" }; }',
    'if (true) { Component.defaultProps = { label: "value" } as Partial<Props>; }',
  ])("retains structured defaultProps syntax %s", async (assignment) => {
    const source = `interface Props { label: string }\nexport const Component = (_props: Props) => null;\n${assignment}`;
    const fixture = createFixture({ "Component.tsx": source });
    const backend = await createBackend(fixture);
    try {
      const result = await backend.analyze({
        fileName: path.join(fixture.root, "Component.tsx"),
        revision: 1,
        source,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.components[0]?.props.label).toMatchObject({
        defaultValue: { value: "value" },
        required: false,
      });
    } finally {
      await backend.dispose();
    }
  });

  for (const testCase of [
    {
      name: "enum-only extraction of literal unions",
      source:
        'interface Props { tone: "a" | "b" } export const Component = (_props: Props) => null;',
      options: { shouldExtractLiteralValuesFromEnum: true },
    },
    {
      name: "commas and nested expressions in defaultProps",
      source:
        'interface Props { label: string; config: { nested: number[] } }\nexport const Component = (_props: Props) => null;\nComponent.defaultProps = { label: "hello, world", config: { nested: [1, 2] } };',
      options: {},
    },
    {
      name: "aliased public component names",
      source:
        "interface Props { label: string } const local = (_props: Props) => null;\nexport { local as Button };",
      options: {},
    },
    {
      name: "aliased component name resolvers",
      source:
        "interface Props { label: string } const local = (_props: Props) => null;\nexport { local as Button };",
      options: {
        componentNameResolver: (symbol: { getName(): string }) =>
          `Resolved${symbol.getName()}`,
      },
    },
  ]) {
    it(`matches legacy for ${testCase.name}`, async () => {
      const fixture = createFixture({ "Component.tsx": testCase.source });
      const config: Options = {
        ...testCase.options,
        tsconfigPath: fixture.tsconfigPath,
      };
      const native = await createBackend(fixture, config);
      const legacy = await createLegacyBackendFactory(config).create({
        rootDir: fixture.root,
        selection: resolveFileSelection(fixture.root, config),
      });
      try {
        const input = {
          fileName: path.join(fixture.root, "Component.tsx"),
          revision: 1,
          source: testCase.source,
        };
        const expected = await legacy.analyze(input);
        const actual = await native.analyze(input);
        expect(expected.status).toBe("ok");
        expect(actual.status).toBe("ok");
        if (expected.status !== "ok" || actual.status !== "ok") return;
        expect(expected.components).toHaveLength(1);
        expect(
          actual.components.map(({ displayName, props }) => ({
            displayName,
            props,
          })),
        ).toEqual(
          expected.components.map(({ displayName, props }) => ({
            displayName,
            props,
          })),
        );
      } finally {
        await native.dispose();
        await legacy.dispose();
      }
    });
  }

  for (const corpus of backendParityCorpus) {
    it(`matches legacy output for ${corpus.name}`, async () => {
      const fixture = createFixture(corpus.files);
      const backend = await createBackend(fixture, corpus.options as Options);
      const componentPath = path.join(fixture.root, corpus.transformFile);
      try {
        const project = await backend.initialize();
        expect(
          normalizeFixtureValue(project.docgenFiles, fixture.root),
        ).toEqual(
          corpus.expectedProjectFiles.filter((fileName) =>
            fileName.endsWith(".tsx"),
          ),
        );
        expect(
          normalizeFixtureValue(project.trackedFiles, fixture.root),
        ).toEqual(corpus.expectedProjectFiles);

        const result = await backend.analyze({
          fileName: componentPath,
          revision: 1,
          source: readFileSync(componentPath, "utf-8"),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(normalizeFixtureValue(result.components, fixture.root)).toEqual(
          corpus.expectedComponents,
        );
        expect(
          normalizeFixtureValue(result.dependencies, fixture.root),
        ).toEqual(corpus.expectedDependencies);
      } finally {
        await backend.dispose();
      }
    });
  }

  it("matches the legacy backend across the component fixture suite", async () => {
    const fixtureRoot = path.join(import.meta.dirname, "__fixtures__");
    const config: Options = {
      compilerOptions: {
        esModuleInterop: true,
        jsx: 2,
        module: 99,
        moduleResolution: 100,
        skipLibCheck: true,
        strict: true,
        target: 9,
      },
      exclude: [],
      include: ["**/*.tsx"],
      shouldExtractValuesFromUnion: true,
    };
    const selection = resolveFileSelection(fixtureRoot, config);
    const legacy = await createLegacyBackendFactory(config).create({
      rootDir: fixtureRoot,
      selection,
    });
    const native = await createNativeBackendFactory(
      { ...config, docgenMode: "native" },
      nativeLoaders,
    ).create({ rootDir: fixtureRoot, selection });
    try {
      for (const fileName of readdirSync(fixtureRoot).filter((candidate) =>
        candidate.endsWith(".tsx"),
      )) {
        const absolutePath = path.join(fixtureRoot, fileName);
        const source = readFileSync(absolutePath, "utf-8");
        const [legacyResult, nativeResult] = await Promise.all([
          legacy.analyze({ fileName: absolutePath, revision: 1, source }),
          native.analyze({ fileName: absolutePath, revision: 1, source }),
        ]);
        expect(legacyResult.status, `${fileName} legacy status`).toBe("ok");
        expect(nativeResult.status, `${fileName} native status`).toBe("ok");
        if (legacyResult.status !== "ok" || nativeResult.status !== "ok") {
          continue;
        }
        expect(nativeResult.components, fileName).toEqual(
          legacyResult.components,
        );
      }
    } finally {
      await Promise.all([legacy.dispose(), native.dispose()]);
    }
  }, 30_000);

  it("refreshes imported prop metadata through a native snapshot update", async () => {
    const fixture = createFixture({
      "Component.tsx": `import type { Props } from "./props";
export const Component = (_props: Props) => null;
`,
      "props.ts": `export interface Props {
  /** Original value. */
  value: string;
}
`,
    });
    const backend = await createBackend(fixture);
    const componentPath = path.join(fixture.root, "Component.tsx");
    const propsPath = path.join(fixture.root, "props.ts");
    const componentSource = readFileSync(componentPath, "utf-8");
    try {
      const first = await backend.analyze({
        fileName: componentPath,
        revision: 1,
        source: componentSource,
      });
      expect(first.status).toBe("ok");
      if (first.status !== "ok") return;
      expect(first.components[0]?.props.value).toMatchObject({
        description: "Original value.",
        type: { name: "string" },
      });

      const updatedProps = `export interface Props {
  /** Updated value. */
  value: number;
}
`;
      writeFileSync(propsPath, updatedProps);
      const update = await backend.update({
        affectedComponentFiles: [componentPath],
        change: {
          fileName: propsPath,
          kind: "change",
          revision: 2,
          source: updatedProps,
        },
      });
      expect(update.status).toBe("ready");

      const second = await backend.analyze({
        fileName: componentPath,
        revision: 2,
        source: componentSource,
      });
      expect(second.status).toBe("ok");
      if (second.status !== "ok") return;
      expect(second.components[0]?.props.value).toMatchObject({
        description: "Updated value.",
        type: { name: "number" },
      });
    } finally {
      await backend.dispose();
    }
  });

  it("keeps shared native metadata fresh and component defaults independent", async () => {
    const makeProps = (description: string, valueType: string) =>
      `export interface BaseProps<T> {
  /** ${description} */
  value: T;
}
export type Props = BaseProps<${valueType}>;
`;
    const makeComponent = (name: string, defaultValue: string) =>
      `import type { Props } from "./props";
export const ${name} = ({ value = ${defaultValue} }: Props) => null;
`;
    const fixture = createFixture({
      "First.tsx": makeComponent("First", '"one"'),
      "Second.tsx": makeComponent("Second", '"two"'),
      "props.ts": makeProps("Before.", "string"),
    });
    const backend = await createBackend(fixture);
    const files = ["First.tsx", "Second.tsx"].map((file) =>
      path.join(fixture.root, file),
    );
    const propsPath = path.join(fixture.root, "props.ts");
    const analyze = async (fileName: string, revision: number) => {
      const result = await backend.analyze({
        fileName,
        revision,
        source: readFileSync(fileName, "utf-8"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Missing docgen metadata");
      expect(result.dependencies).toContain(normalizeBoundaryPath(propsPath));
      return result.components[0]?.props.value;
    };
    try {
      for (const [index, fileName] of files.entries()) {
        expect(await analyze(fileName, 1)).toMatchObject({
          description: "Before.",
          defaultValue: { value: index === 0 ? "one" : "two" },
          type: { name: "string" },
        });
      }
      const updated = makeProps("After.", '"one" | "two" | "three"');
      writeFileSync(propsPath, updated);
      await backend.update({
        affectedComponentFiles: files,
        change: {
          fileName: propsPath,
          kind: "change",
          revision: 2,
          source: updated,
        },
      });
      for (const [index, fileName] of files.entries()) {
        const prop = await analyze(fileName, 2);
        expect(prop).toMatchObject({
          description: "After.",
          defaultValue: { value: index === 0 ? "one" : "two" },
        });
        expect(prop?.type.name.split(" | ").sort()).toEqual([
          '"one"',
          '"three"',
          '"two"',
        ]);
      }
    } finally {
      await backend.dispose();
    }
  });

  it.each([false, true])(
    "analyzes an in-memory source override (standalone=%s)",
    async (standalone) => {
      const diskSource = `interface Props { value: string }
export const Component = (_props: Props) => null;
`;
      const memorySource = diskSource.replace("value: string", "value: number");
      const fixture = createFixture({ "Component.tsx": diskSource });
      const backend = await createBackend(
        fixture,
        standalone ? { compilerOptions: { jsx: 1 } } : {},
      );
      const componentPath = path.join(fixture.root, "Component.tsx");
      try {
        const result = await backend.analyze({
          fileName: componentPath,
          revision: 1,
          source: memorySource,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.components[0]?.props.value.type.name).toBe("number");
        expect(readFileSync(componentPath, "utf-8")).toBe(diskSource);
        if (!backend.analyzeMany)
          throw new Error("Expected native batch analysis");
        const results = await backend.analyzeMany([
          { fileName: componentPath, revision: 2, source: memorySource },
          { fileName: componentPath, revision: 2, source: diskSource },
        ]);
        expect(
          results.map((entry) =>
            entry.status === "ok"
              ? entry.components[0]?.props.value.type.name
              : entry.status,
          ),
        ).toEqual(["number", "string"]);
      } finally {
        await backend.dispose();
      }
    },
  );

  it("supports componentNameResolver through the native symbol facade", async () => {
    const fixture = createFixture({
      "Component.tsx": `export interface Props {
  value: string;
}

export const Component = (_props: Props) => null;
`,
    });
    const backend = await createBackend(fixture, {
      componentNameResolver(symbol, source) {
        return `${path.basename(source.fileName)}:${symbol.getName()}`;
      },
    });
    const componentPath = path.join(fixture.root, "Component.tsx");
    try {
      const result = await backend.analyze({
        fileName: componentPath,
        revision: 1,
        source: readFileSync(componentPath, "utf-8"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.components[0]?.displayName).toBe("Component.tsx:Component");
    } finally {
      await backend.dispose();
    }
  });

  it("targets the named function in a default export", async () => {
    const source =
      "export default function Button(props: { label: string }) { return null; }";
    const fixture = createFixture({ "Button.tsx": source });
    const backend = await createBackend(fixture);
    try {
      const result = await backend.analyze({
        fileName: path.join(fixture.root, "Button.tsx"),
        revision: 1,
        source,
      });
      expect(result).toMatchObject({
        status: "ok",
        components: [
          {
            displayName: "Button",
            targetExpression: "Button",
            props: { label: { type: { name: "string" } } },
          },
        ],
      });
    } finally {
      await backend.dispose();
    }
  });

  it("reads same-line displayName assignments without matching comments", async () => {
    const source = `/*
Button.displayName = "Comment";
*/
export const Button = () => null; Button.displayName = "Custom" as const;
if (import.meta.env.DEV) Button.displayName = "DevOnly";
{ const Button = () => null; Button.displayName = "BlockLocal"; }
export const Other = () => null;
function unrelated() {
  const Other = () => null;
  Other.displayName = "Shadow";
}`;
    const fixture = createFixture({ "Button.tsx": source });
    const backend = await createBackend(fixture);
    try {
      const result = await backend.analyze({
        fileName: path.join(fixture.root, "Button.tsx"),
        revision: 1,
        source,
      });
      expect(result).toMatchObject({
        status: "ok",
        components: [
          { targetExpression: "Button", displayName: "Custom" },
          { targetExpression: "Other", displayName: "Other" },
        ],
      });
    } finally {
      await backend.dispose();
    }
  });

  it.for([true, false])(
    "preserves exported names in a production build with setDisplayName=%s",
    async (setDisplayName, { onTestFinished }) => {
      vi.stubEnv("NODE_ENV", "production");
      onTestFinished(() => vi.unstubAllEnvs());
      const fixture = createFixture({
        "Buttons.tsx": `export const Button = () => null;
Button.displayName = "Outer";
if (import.meta.env.DEV) Button.displayName = "DevButton";

export const Link = () => null; Link.displayName = "Public";
{
  const Link = () => null;
  Link.displayName = "Private";
}

export const Badge = () => null;
Badge.displayName = import.meta.env.PROD ? "Production" : "Development";

export const Icon = () => null;
if (import.meta.env.DEV) Icon.displayName = "DevIcon";`,
      });
      const config: Options = { docgenMode: "native", setDisplayName };
      const result = await build({
        root: fixture.root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          createPlugin(
            config,
            createNativeBackendFactory(config, nativeLoaders),
          ),
        ],
        build: {
          write: false,
          lib: {
            entry: path.join(fixture.root, "Buttons.tsx"),
            formats: ["es"],
            fileName: "buttons",
          },
        },
      });
      if (!Array.isArray(result))
        throw new Error("Expected Vite library output");
      const code = result[0].output[0].code;
      const components = await import(
        /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
      );
      for (const [name, expected] of [
        ["Button", "Outer"],
        ["Link", "Public"],
        ["Badge", "Production"],
      ]) {
        expect(components[name].displayName).toBe(expected);
        expect(components[name].__docgenInfo.displayName).toBe(expected);
      }
      expect(components.Icon.displayName).toBe(
        setDisplayName ? "Icon" : undefined,
      );
      expect(components.Icon.__docgenInfo.displayName).toBe("Icon");
    },
  );

  it("merges discriminated unions without requiring variant-only props", async () => {
    const source = `type Props =
  | { kind: "url"; href: string; label: string; id: string }
  | { kind: "action"; onClick(): void; label?: string; id: number }
  | { kind: "text"; label: string };
export const Button = (_props: Props) => null;`;
    const fixture = createFixture({ "Button.tsx": source });
    const backend = await createBackend(fixture, {
      shouldExtractValuesFromUnion: true,
      shouldSortUnions: true,
    });
    try {
      const result = await backend.analyze({
        fileName: path.join(fixture.root, "Button.tsx"),
        revision: 1,
        source,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      const props = result.components[0]?.props;
      expect(props).toMatchObject({
        kind: {
          required: true,
          type: {
            name: "enum",
            value: [
              { value: '"action"' },
              { value: '"text"' },
              { value: '"url"' },
            ],
          },
        },
        href: { required: false, type: { name: "string" } },
        onClick: { required: false, type: { name: "() => void" } },
        label: { required: false },
        id: { required: false },
      });
      expect(props?.id.type.name.split(" | ").sort()).toEqual([
        "number",
        "string",
      ]);
      expect(props?.kind.type.raw?.split(" | ").sort()).toEqual([
        '"action"',
        '"text"',
        '"url"',
      ]);
    } finally {
      await backend.dispose();
    }
  });

  it("targets the local runtime binding for an aliased named export", async () => {
    const fixture = createFixture({
      "Component.tsx": `const Local = (_props: { value: string }) => null;
export { Local as Public };
`,
    });
    const backend = await createBackend(fixture);
    const componentPath = path.join(fixture.root, "Component.tsx");
    try {
      const result = await backend.analyze({
        fileName: componentPath,
        revision: 1,
        source: readFileSync(componentPath, "utf-8"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.components).toHaveLength(1);
      expect(result.components[0]?.targetExpression).toBe("Local");
    } finally {
      await backend.dispose();
    }
  });

  it("skips direct cross-module re-exports without a local binding", async () => {
    const fixture = createFixture({
      "Component.tsx": `export default function Component(
  _props: { value: string },
) {
  return null;
}
`,
      "Reexport.tsx": 'export { default as Public } from "./Component";\n',
    });
    const backend = await createBackend(fixture);
    const reexportPath = path.join(fixture.root, "Reexport.tsx");
    try {
      const result = await backend.analyze({
        fileName: reexportPath,
        revision: 1,
        source: readFileSync(reexportPath, "utf-8"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.components).toEqual([]);
    } finally {
      await backend.dispose();
    }
  });

  it("tracks imported generic type arguments as HMR dependencies", async () => {
    const fixture = createFixture({
      "Component.tsx": `import type { Item } from "./item";

interface Props {
  items: Item[];
}

export const Component = (_props: Props) => null;
`,
      "item.ts": `export interface Item {
  label: string;
}
`,
    });
    const backend = await createBackend(fixture);
    const componentPath = path.join(fixture.root, "Component.tsx");
    const itemPath = path.join(fixture.root, "item.ts");
    try {
      const result = await backend.analyze({
        fileName: componentPath,
        revision: 1,
        source: readFileSync(componentPath, "utf-8"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.dependencies).toContain(itemPath);
    } finally {
      await backend.dispose();
    }
  });

  it("expands an imported optional literal-union alias", async () => {
    const fixture = createFixture({
      "Component.tsx": `import type { Tone } from "./tone";

interface Props {
  tone?: Tone;
}

export const Component = (_props: Props) => null;
`,
      "tone.ts": `export type Tone = "base" | "contrast";
`,
    });
    const backend = await createBackend(fixture, {
      shouldExtractValuesFromUnion: true,
      shouldRemoveUndefinedFromOptional: true,
    });
    const componentPath = path.join(fixture.root, "Component.tsx");
    try {
      const result = await backend.analyze({
        fileName: componentPath,
        revision: 1,
        source: readFileSync(componentPath, "utf8"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.components[0]?.props.tone.type).toMatchObject({
        name: "enum",
        value: [{ value: '"base"' }, { value: '"contrast"' }],
      });
    } finally {
      await backend.dispose();
    }
  });

  it("reuses inherited prop types per project and snapshot in bulk analysis", async () => {
    const projects = ["First", "Second"];
    const attributes = Array.from(
      { length: 64 },
      (_, index) => `attr${index}?: string;`,
    );
    const declaration = "node_modules/buttons/index.d.ts";
    const props = (type: string) =>
      `import type { ButtonProps } from "buttons";
export interface Props extends ButtonProps { value: ${type} }`;
    const files: Record<string, string> = {
      [declaration]: `export interface ButtonProps { ${attributes.join("\n")} }`,
      "props.ts": props("string"),
    };
    for (const project of projects) {
      files[`${project}/tsconfig.json`] = JSON.stringify({
        compilerOptions: {
          composite: true,
          jsx: "preserve",
          module: "ESNext",
          moduleResolution: "Bundler",
        },
        include: ["*.tsx", "../props.ts"],
      });
      for (let index = 0; index < 16; index++) {
        const name = `${project}${index}`;
        files[`${project}/${name}.tsx`] =
          `import type { Props } from "../props";
export const ${name} = (_props: Props) => null;`;
      }
    }
    const fixture = createFixture(files);
    writeFileSync(
      fixture.tsconfigPath,
      JSON.stringify({
        files: [],
        references: projects.map((name) => ({ path: `./${name}` })),
      }),
    );
    const inputs = Object.entries(files)
      .filter(([file]) => file.endsWith(".tsx"))
      .map(([file, source]) => ({
        fileName: normalizeBoundaryPath(path.join(fixture.root, file)),
        source,
      }));
    const dependency = normalizeBoundaryPath(
      path.join(fixture.root, declaration),
    );
    const controls: InternalBenchmarkControls = {
      collectNativeRequestProfile: true,
    };
    const sizes: number[] = [];
    const backend = await createBackend(
      fixture,
      { __benchmark: controls },
      recordBatchSizes(sizes),
    );
    const checkBatch = async (revision: number, type: string) => {
      if (!backend.analyzeMany)
        throw new Error("Expected native batch analysis");
      controls.resetNativeRequestProfile?.();
      sizes.length = 0;
      const results = await backend.analyzeMany(
        inputs.map((input) => ({ ...input, revision })),
      );
      expect(results).toHaveLength(inputs.length);
      for (const [index, result] of results.entries()) {
        expect(result.status).toBe("ok");
        if (result.status !== "ok") continue;
        expect(result.dependencies).toContain(dependency);
        const component = result.components[0];
        expect(component.displayName).toBe(
          path.basename(inputs[index].fileName, ".tsx"),
        );
        expect(Object.keys(component.props)).toEqual(["value"]);
        expect(component.props.value.type.name).toBe(type);
      }
      const profile = controls.getNativeRequestProfile?.() as {
        logicalMethods: Record<string, number>;
      };
      // Allow one type lookup per inherited attribute per project, plus
      // the component and visible prop for each file.
      expect(
        profile.logicalMethods.getTypeOfSymbolAtLocation,
      ).toBeLessThanOrEqual(
        projects.length * attributes.length + inputs.length * 2,
      );
      // One representative per project, then bounded batches of wide props.
      expect(sizes).toEqual([2, 16, 14]);
    };
    try {
      await backend.initialize();
      await checkBatch(1, "string");
      const fileName = path.join(fixture.root, "props.ts");
      const source = props("number");
      writeFileSync(fileName, source);
      await backend.update({
        affectedComponentFiles: inputs.map((input) => input.fileName),
        change: { fileName, kind: "change", revision: 2, source },
      });
      await checkBatch(2, "number");
    } finally {
      await backend.dispose();
    }
  });

  it("keeps source overrides and revisions separate when a batch repeats a path", async () => {
    const source = "export const Button = (_props: { value: string }) => null;";
    const fixture = createFixture({ "Button.tsx": source });
    const fileName = normalizeBoundaryPath(
      path.join(fixture.root, "Button.tsx"),
    );
    const backend = await createBackend(fixture);
    try {
      const inputs = Array.from({ length: 8 }, (_, index) => ({
        fileName,
        revision: index + 1,
        source: index === 0 ? source.replace("string", "number") : source,
      }));
      const results = await backend.analyzeMany?.(inputs);
      expect(results).toHaveLength(inputs.length);
      for (const [index, input] of inputs.entries()) {
        expect(results?.[index]).toMatchObject({
          revision: input.revision,
          status: "ok",
          components: [
            {
              props: {
                value: { type: { name: index === 0 ? "number" : "string" } },
              },
            },
          ],
        });
      }
    } finally {
      await backend.dispose();
    }
  });

  it("interleaves bulk component analysis through batched transport", async () => {
    const fixture = createFixture({
      "First.tsx": `interface Props { label: string }
export const First = (_props: Props) => null;
`,
      "Second.tsx": `interface Props { count: number }
export const Second = (_props: Props) => null;
`,
    });
    const controls: InternalBenchmarkControls = {
      collectNativeRequestProfile: true,
    };
    const backend = await createBackend(fixture, { __benchmark: controls });
    const files = ["First.tsx", "Second.tsx"].map((fileName) =>
      path.join(fixture.root, fileName),
    );
    try {
      await backend.initialize();
      expect(backend.analyzeMany).toBeTypeOf("function");
      controls.resetNativeRequestProfile?.();
      const results = await backend.analyzeMany?.(
        files.map((fileName) => ({
          fileName,
          revision: 1,
          source: readFileSync(fileName, "utf-8"),
        })),
      );
      expect(results?.map(({ status }) => status)).toEqual(["ok", "ok"]);
      const profile = controls.getNativeRequestProfile?.() as
        | {
            logicalMethods: Record<string, number>;
            logicalRequestCount: number;
            physicalMethods: Record<string, number>;
            physicalRequestCount: number;
          }
        | undefined;
      expect(profile?.logicalMethods.getSymbolOfSourceFile).toBe(2);
      expect(profile?.physicalMethods.getSymbolOfSourceFile).toBeUndefined();
      expect(profile?.physicalMethods.batchRequests).toBeGreaterThan(0);
      expect(profile?.physicalRequestCount).toBeLessThan(
        profile?.logicalRequestCount ?? 0,
      );
    } finally {
      await backend.dispose();
    }
  });

  it.each([
    {
      scenario: "plain props",
      options: {},
      expected: [1, 48, 48, 48, 48, 48, 16],
    },
    {
      scenario: "custom prop filter",
      options: { propFilter: () => true },
      expected: [256, 1],
    },
    {
      scenario: "custom name resolver",
      options: { componentNameResolver: () => undefined },
      expected: [256, 1],
    },
  ])(
    "bounds native batches without excessive round trips for $scenario",
    async ({ options, expected }) => {
      const files = Object.fromEntries(
        Array.from({ length: 257 }, (_, index) => [
          `Component${index}.tsx`,
          `interface Props${index} { value: string }
export const Component${index} = (_props: Props${index}) => null;
`,
        ]),
      );
      const fixture = createFixture(files);
      const batchSizes: number[] = [];
      const backend = await createBackend(
        fixture,
        options,
        recordBatchSizes(batchSizes),
      );
      try {
        await backend.initialize();
        batchSizes.length = 0;
        const results = await backend.analyzeMany?.(
          Object.keys(files).map((relativePath) => {
            const fileName = normalizeBoundaryPath(
              path.join(fixture.root, relativePath),
            );
            return {
              fileName,
              revision: 1,
              source: readFileSync(fileName, "utf-8"),
            };
          }),
        );
        expect(results).toHaveLength(257);
        expect(results?.every(({ status }) => status === "ok")).toBe(true);
        expect(batchSizes).toEqual(expected);
      } finally {
        await backend.dispose();
      }
    },
    30_000,
  );

  it("reports native timing and request profiles to the benchmark harness", async () => {
    const fixture = createFixture({
      "Component.tsx": `interface Props { label: string }
export const Component = (_props: Props) => null;
`,
    });
    const controls: InternalBenchmarkControls = {
      collectNativeRequestProfile: true,
      collectNativeTiming: true,
    };
    const backend = await createBackend(fixture, { __benchmark: controls });
    const componentPath = path.join(fixture.root, "Component.tsx");
    try {
      await backend.initialize();
      expect(controls.getNativeTimingInfo).toBeTypeOf("function");
      expect(controls.getNativeRequestProfile).toBeTypeOf("function");
      expect(controls.resetNativeTimingInfo).toBeTypeOf("function");
      expect(controls.resetNativeRequestProfile).toBeTypeOf("function");
      controls.resetNativeRequestProfile?.();
      controls.resetNativeTimingInfo?.();

      await backend.analyze({
        fileName: componentPath,
        revision: 1,
        source: readFileSync(componentPath, "utf-8"),
      });
      const timing = controls.getNativeTimingInfo?.() as
        | {
            enabled: boolean;
            totals: {
              requestCount: number;
              serverTimeMs: number;
              transportOverheadMs: number;
            };
          }
        | undefined;
      const requestProfile = controls.getNativeRequestProfile?.() as
        | {
            logicalMethods: Record<string, number>;
            logicalRequestCount: number;
            physicalMethods: Record<string, number>;
            physicalRequestCount: number;
          }
        | undefined;
      expect(timing?.enabled).toBe(true);
      expect(timing?.totals.requestCount).toBeGreaterThan(0);
      expect(timing?.totals.serverTimeMs).toBeGreaterThanOrEqual(0);
      expect(timing?.totals.transportOverheadMs).toBeGreaterThanOrEqual(0);
      expect(requestProfile?.physicalRequestCount).toBe(
        timing?.totals.requestCount,
      );
      expect(requestProfile?.logicalRequestCount).toBeGreaterThanOrEqual(
        requestProfile?.physicalRequestCount ?? 0,
      );
      expect(
        Object.values(requestProfile?.logicalMethods ?? {}).reduce(
          (total, count) => total + count,
          0,
        ),
      ).toBe(requestProfile?.logicalRequestCount);
      expect(
        Object.values(requestProfile?.physicalMethods ?? {}).reduce(
          (total, count) => total + count,
          0,
        ),
      ).toBe(requestProfile?.physicalRequestCount);
    } finally {
      await backend.dispose();
    }
    expect(controls.getNativeTimingInfo).toBeUndefined();
    expect(controls.getNativeRequestProfile).toBeUndefined();
    expect(controls.resetNativeTimingInfo).toBeUndefined();
    expect(controls.resetNativeRequestProfile).toBeUndefined();
  });

  it("reports serializable plugin phases and structured analysis", async () => {
    const fixture = createFixture({
      "Component.tsx":
        "interface Props { label: string }\nexport const Component = (_props: Props) => null;\n",
    });
    const analysisEvents: InternalBenchmarkAnalysisEvent[] = [];
    const phaseEvents: InternalBenchmarkPhaseEvent[] = [];
    const controls: InternalBenchmarkControls = {
      collectNativeTiming: true,
      onAnalysis: (event) => analysisEvents.push(event),
      onPhase: (event) => phaseEvents.push(event),
    };
    const config: Options = {
      __benchmark: controls,
      docgenMode: "native",
      fileSystemCache: false,
      tsconfigPath: fixture.tsconfigPath,
    };
    const plugin = createPlugin(
      config,
      createNativeBackendFactory(config, nativeLoaders),
    );
    const componentPath = path.join(fixture.root, "Component.tsx");
    const source = readFileSync(componentPath, "utf-8");
    const context = { warn() {} } as never;
    try {
      if (typeof plugin.configResolved === "function") {
        await plugin.configResolved.call(context, {
          command: "serve",
          root: fixture.root,
        } as never);
      }
      await expect(
        runTransformHook(plugin, context, source, componentPath),
      ).resolves.not.toBe(source);
    } finally {
      if (typeof plugin.closeBundle === "function") {
        await plugin.closeBundle.call(context);
      }
    }

    expect(phaseEvents.map(({ phase }) => phase)).toEqual(
      expect.arrayContaining([
        "native-project-sync",
        "backend-initialize",
        "backend-analyze",
        "code-generation",
      ]),
    );
    expect(
      phaseEvents.every(
        ({ durationMs }) => Number.isFinite(durationMs) && durationMs >= 0,
      ),
    ).toBe(true);
    expect(analysisEvents).toHaveLength(1);
    expect(analysisEvents[0]?.result.status).toBe("ok");
    expect(() => JSON.stringify(analysisEvents[0]?.result)).not.toThrow();
  });

  it("keeps benchmark callbacks observational for success and error results", async () => {
    const fixture = createFixture({
      "Component.tsx":
        "interface Props { label: string }\nexport const Component = (_props: Props) => null;\n",
    });
    const errorAnalysisEvents: InternalBenchmarkAnalysisEvent[] = [];
    const config: Options = {
      __benchmark: {
        onAnalysis(event) {
          errorAnalysisEvents.push(event);
        },
        onPhase() {
          throw new Error("phase observer failure");
        },
      },
      componentNameResolver() {
        throw new Error("resolver failure");
      },
      docgenMode: "native",
      fileSystemCache: false,
      tsconfigPath: fixture.tsconfigPath,
    };
    const plugin = createPlugin(
      config,
      createNativeBackendFactory(config, nativeLoaders),
    );
    const componentPath = path.join(fixture.root, "Component.tsx");
    const source = readFileSync(componentPath, "utf-8");
    const warnings: string[] = [];
    const context = {
      warn(message: string) {
        warnings.push(message);
      },
    } as never;
    try {
      if (typeof plugin.configResolved === "function") {
        await plugin.configResolved.call(context, {
          command: "serve",
          root: fixture.root,
        } as never);
      }
      await expect(
        runTransformHook(plugin, context, source, componentPath),
      ).resolves.toBe(source);
    } finally {
      if (typeof plugin.closeBundle === "function") {
        await plugin.closeBundle.call(context);
      }
    }

    expect(errorAnalysisEvents).toHaveLength(1);
    expect(errorAnalysisEvents[0]?.result.status).toBe("error");
    expect(warnings).toEqual([
      expect.stringContaining("Failed to generate docgen"),
    ]);
  });

  it("reports an actionable error when the 7.1 API is unavailable", async () => {
    const fixture = createFixture({
      "Component.tsx": "export const Component = () => null;\n",
    });
    const config: Options = {
      docgenMode: "native",
      tsconfigPath: fixture.tsconfigPath,
    };
    const factory = createNativeBackendFactory(config, {
      loadAst: nativeLoaders.loadAst,
      loadSync: () => Promise.reject(new Error("missing export")),
    });

    await expect(
      factory.create({
        rootDir: fixture.root,
        selection: resolveFileSelection(fixture.root, config),
      }),
    ).rejects.toThrowError(/typescript\/sync.*typescript@\^7\.1\.2/i);
  });
});
