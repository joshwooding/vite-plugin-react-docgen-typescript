import { once } from "node:events";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { build, createServer, resolveConfig, type ViteDevServer } from "vite";
import { afterEach, expect, it, vi } from "vitest";
import reactDocgen from "../index";
import type {
  InternalBenchmarkPhaseEvent,
  Options,
  PublicLegacyOptions,
} from "../utils/options";

const component = `import type { Shared } from "./shared";
export function Button(props: Shared) { return <button>{props.tone}</button>; }`;
const shared = (description: string) =>
  `export interface Shared {
  /** ${description} */
  tone: "primary" | "neutral";
}`;

async function fixture() {
  const root = await mkdtemp(path.join(process.cwd(), ".docgen-query-test-"));
  await Promise.all([
    writeFile(path.join(root, "Button.tsx"), component),
    writeFile(path.join(root, "shared.ts"), shared("Original description.")),
    writeFile(
      path.join(root, "index.html"),
      '<script type="module" src="/entry.ts"></script>',
    ),
    writeFile(
      path.join(root, "entry.ts"),
      `import { Button } from "./Button"; window.Button = Button;`,
    ),
    writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx" },
        include: ["*.ts", "*.tsx"],
      }),
    ),
  ]);
  return root;
}

afterEach(() => vi.unstubAllEnvs());

function resolvePluginConfig(options: PublicLegacyOptions) {
  return resolveConfig(
    {
      configFile: false,
      plugins: [reactDocgen(options)],
    },
    "serve",
  );
}

it.each([false, { enabled: false }])(
  "allows a disabled file system cache in on-demand mode (%j)",
  async (fileSystemCache) => {
    await expect(
      resolvePluginConfig({ docgenActivation: "on-demand", fileSystemCache }),
    ).resolves.toBeDefined();
  },
);

it.each([true, {}, { enabled: true }])(
  "rejects an enabled file system cache in on-demand mode (%j)",
  async (fileSystemCache) => {
    await expect(
      resolvePluginConfig({ docgenActivation: "on-demand", fileSystemCache }),
    ).rejects.toThrow("on-demand does not support fileSystemCache");
  },
);

it("allows a custom typePropName only for inline metadata", async () => {
  await expect(
    resolvePluginConfig({ typePropName: "tsType" }),
  ).resolves.toBeDefined();
  await expect(
    resolvePluginConfig({
      docgenActivation: "on-demand",
      typePropName: "type",
    }),
  ).resolves.toBeDefined();
  await expect(
    resolvePluginConfig({
      docgenActivation: "on-demand",
      typePropName: "tsType",
    }),
  ).rejects.toThrow('on-demand requires typePropName to be "type"');
});

it.each([
  ["local", "legacy"],
  ["workspace", "legacy"],
  ["local", "native"],
  ["workspace", "native"],
] as const)(
  "serves fresh metadata separately from runtime imports: %s / %s",
  async (topology, docgenMode) => {
    if (docgenMode === "native") {
      vi.stubEnv("VITE_RDT_NATIVE_TYPESCRIPT_PACKAGE", "typescript71");
      vi.resetModules();
    }
    const fixtureRoot = await fixture();
    let root = fixtureRoot;
    let source = fixtureRoot;
    const workspace = topology === "workspace";
    if (workspace) {
      root = path.join(fixtureRoot, "app");
      source = path.join(fixtureRoot, "ui");
      await Promise.all([mkdir(root), mkdir(source)]);
      await Promise.all(
        ["Button.tsx", "shared.ts", "tsconfig.json"].map((file) =>
          rename(path.join(fixtureRoot, file), path.join(source, file)),
        ),
      );
      await writeFile(
        path.join(source, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { jsx: "react-jsx", composite: true },
          include: ["*.ts", "*.tsx"],
        }),
      );
      await writeFile(
        path.join(root, "tsconfig.json"),
        JSON.stringify({ files: [], references: [{ path: "../ui" }] }),
      );
    }
    const url = (file: string) =>
      workspace
        ? `/@fs/${path.join(source, file).replaceAll(path.sep, "/")}`
        : file;
    const phases: InternalBenchmarkPhaseEvent[] = [];
    const options = {
      docgenActivation: "on-demand",
      docgenMode,
      tsconfigPath: "tsconfig.json",
      __benchmark: { onPhase: (event) => phases.push(event) },
      shouldExtractValuesFromUnion: true,
      ...(workspace ? { include: ["../ui/**/*.tsx"] } : {}),
    } satisfies Options;
    let server: ViteDevServer | undefined;
    try {
      server = await createServer({
        configFile: false,
        root,
        plugins: [(await import("../index")).default(options)],
        server: {
          host: "127.0.0.1",
          port: 0,
          watch: { usePolling: true, interval: 25 },
        },
        optimizeDeps: { noDiscovery: true },
      });
      await server.listen();
      const base = server.resolvedUrls?.local[0];
      expect(base).toBeTruthy();
      const request = async (url: string) => {
        const res = await fetch(new URL(url, base));
        expect(res.status).toBe(200);
        return res.text();
      };
      const button = url("Button.tsx");
      const runtime = await request(button);
      expect(runtime).toContain("function Button");
      expect(runtime).not.toContain("__docgenInfo");
      expect(
        await request(`${button}?react-docgen-extra&name=react-docgen`),
      ).toContain("function Button");
      const added = once(server.watcher, "add");
      await writeFile(path.join(root, "other.tsx"), "export const other = 0;");
      await added;
      await request("other.tsx");
      expect(phases).toEqual([]);

      const metadata = `${button}?react-docgen`;
      const restored = `${metadata}&lang.tsx`;
      const docs = await request(metadata);
      expect(docs).toContain("Original description.");
      expect(docs).toContain("primary");
      expect(docs).toContain("neutral");
      expect(docs).not.toContain("function Button");
      expect(await request(metadata)).toBe(docs);
      expect(await request(restored)).toContain("Original description.");
      expect(await request(`${button}?v=123&react-docgen`)).toContain(
        "Original description.",
      );
      expect(
        phases.filter(({ phase }) => phase === "backend-analyze"),
      ).toHaveLength(1);

      await writeFile(
        path.join(source, "shared.ts"),
        shared("Updated shared description."),
      );
      await expect
        .poll(() => request(metadata), {
          timeout: 5000,
        })
        .toContain("Updated shared description.");
      expect(await request(restored)).toContain("Updated shared description.");
      expect(await request(button)).toBe(runtime);
      expect(
        phases.filter(({ phase }) => phase === "backend-analyze"),
      ).toHaveLength(2);
    } finally {
      await server?.close();
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  },
  15000,
);

it.each([
  ["direct import", `import docs from "./Button?react-docgen";`],
  [
    "glob with restored extension",
    `const docs = import.meta.glob("./*.tsx", { query: "?react-docgen", import: "default", eager: true });`,
  ],
])(
  "only initializes in production for metadata queries (%s)",
  async (_, entry) => {
    const root = await fixture();
    const phases: InternalBenchmarkPhaseEvent[] = [];
    const buildApp = () => {
      const options = {
        docgenActivation: "on-demand",
        tsconfigPath: "tsconfig.json",
        __benchmark: { onPhase: (event) => phases.push(event) },
      } satisfies Options;
      return build({
        configFile: false,
        logLevel: "silent",
        experimental: { importGlobRestoreExtension: true },
        root,
        plugins: [reactDocgen(options)],
        build: { write: false },
      });
    };
    try {
      await buildApp();
      expect(phases).toEqual([]);
      await writeFile(
        path.join(root, "entry.ts"),
        `${entry} window.docs = docs;`,
      );
      const result = [await buildApp()].flat();
      const output = result.flatMap((entry) =>
        "output" in entry ? entry.output : [],
      );
      expect(
        output.some(
          (chunk) =>
            "code" in chunk && chunk.code.includes("Original description."),
        ),
      ).toBe(true);
      expect(
        phases.filter(({ phase }) => phase === "backend-initialize"),
      ).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  15000,
);
