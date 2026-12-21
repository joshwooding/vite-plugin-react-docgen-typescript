import { once } from "node:events";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { build, createServer, resolveConfig, type ViteDevServer } from "vite";
import { afterEach, expect, it, vi } from "vitest";
import reactDocgen from "../index";
import type { InternalBenchmarkPhaseEvent, Options } from "../utils/options";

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

function resolveOnDemandConfig(fileSystemCache: Options["fileSystemCache"]) {
  return resolveConfig(
    {
      configFile: false,
      plugins: [
        reactDocgen({ docgenActivation: "on-demand", fileSystemCache }),
      ],
    },
    "serve",
  );
}

it.each([false, { enabled: false }])(
  "allows a disabled file system cache in on-demand mode (%j)",
  async (cache) => {
    await expect(resolveOnDemandConfig(cache)).resolves.toBeDefined();
  },
);

it.each([true, {}, { enabled: true }])(
  "rejects an enabled file system cache in on-demand mode (%j)",
  async (cache) => {
    await expect(resolveOnDemandConfig(cache)).rejects.toThrow(
      "on-demand does not support fileSystemCache",
    );
  },
);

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
    const options: Options = {
      docgenActivation: "on-demand",
      docgenMode,
      tsconfigPath: "tsconfig.json",
      __benchmark: { onPhase: (event) => phases.push(event) },
      shouldExtractValuesFromUnion: true,
      ...(workspace ? { include: ["../ui/**/*.tsx"] } : {}),
    };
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
      const runtime = await request(url("Button.tsx"));
      expect(runtime).toContain("function Button");
      expect(runtime).not.toContain("__docgenInfo");
      const added = once(server.watcher, "add");
      await writeFile(path.join(root, "other.tsx"), "export const other = 0;");
      await added;
      await request("other.tsx");
      expect(phases).toEqual([]);

      const docs = await request(`${url("Button.tsx")}?react-docgen`);
      expect(docs).toContain("Original description.");
      expect(docs).toContain("primary");
      expect(docs).toContain("neutral");
      expect(docs).not.toContain("function Button");
      expect(await request(`${url("Button.tsx")}?react-docgen`)).toBe(docs);
      expect(
        phases.filter(({ phase }) => phase === "backend-analyze"),
      ).toHaveLength(1);

      await writeFile(
        path.join(source, "shared.ts"),
        shared("Updated shared description."),
      );
      await expect
        .poll(() => request(`${url("Button.tsx")}?react-docgen`), {
          timeout: 5000,
        })
        .toContain("Updated shared description.");
      expect(await request(url("Button.tsx"))).toBe(runtime);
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

it("does not initialize in production without a query and builds explicitly imported metadata", async () => {
  const root = await fixture();
  const phases: InternalBenchmarkPhaseEvent[] = [];
  const buildApp = () => {
    const options: Options = {
      docgenActivation: "on-demand",
      tsconfigPath: "tsconfig.json",
      __benchmark: { onPhase: (event) => phases.push(event) },
    };
    return build({
      configFile: false,
      logLevel: "silent",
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
      `import docs from "./Button?react-docgen"; window.docs = docs;`,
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
}, 15000);
