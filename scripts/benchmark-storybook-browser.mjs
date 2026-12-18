import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixtureWorkspace = path.join(root, "benchmarks/storybook10");
const requireFromFixture = createRequire(
  path.join(fixtureWorkspace, "package.json"),
);
const packagePath = requireFromFixture.resolve("storybook/package.json");
const storybook = JSON.parse(await readFile(packagePath, "utf8"));
const cli = path.resolve(
  path.dirname(packagePath),
  typeof storybook.bin === "string" ? storybook.bin : storybook.bin.storybook,
);
const entry = path.join(
  root,
  "packages/vite-plugin-react-docgen-typescript/dist/index.mjs",
);
const timeout = 90_000;
const initial = "Benchmark tone before edit.";
const edited = "Benchmark tone after edit.";
const docsPath = (name) => `/?path=/docs/docgen-benchmark-${name}--docs`;
const requireFromRoot = createRequire(import.meta.url);
const startProcess = (args) => {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: fixtureWorkspace,
    env: {
      ...process.env,
      STORYBOOK_DISABLE_TELEMETRY: "1",
      VITE_RDT_NATIVE_TYPESCRIPT_PACKAGE: "typescript71",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      log = (log + chunk).slice(-10_000);
    });
  }
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  // The caller can still await the rejection; avoid unhandled rejections while
  // it is waiting for Storybook's readiness endpoint.
  void closed.catch(() => {});
  return {
    child,
    closed,
    log: () => log,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 3_000);
      try {
        await closed;
      } finally {
        clearTimeout(killTimer);
      }
    },
  };
};

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function waitForStorybook(server, origin) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error("Storybook exited before its story index was available");
    }
    try {
      const response = await fetch(`${origin}/index.json`, {
        signal: AbortSignal.timeout(1_000),
      });
      const index = response.ok && (await response.json());
      if (index?.entries?.["docgen-benchmark-alpha--docs"]) return;
    } catch {
      // Startup can briefly refuse connections or return an incomplete index.
    }
    await sleep(50);
  }
  throw new Error("Timed out waiting for Storybook's generated Docs index");
}

async function writeFixture(dir, strategy, pluginEntry) {
  const fixture = path.join(dir, "stories");
  await mkdir(fixture);
  const writeProps = (description) =>
    writeFile(
      path.join(fixture, "shared.ts"),
      `export interface SharedProps {
  /** ${description} */
  tone?: "quiet" | "loud";
}`,
    );
  await writeProps(initial);
  for (const name of ["Alpha", "Beta"]) {
    await writeFile(
      path.join(fixture, `${name}.tsx`),
      `import type { SharedProps } from "./shared";
export function ${name}({ tone }: SharedProps) {
  return <button>{tone ?? "quiet"}</button>;
}
`,
    );
    if (name === "Beta") {
      await writeFile(
        path.join(fixture, "beta-exports.ts"),
        'export { Beta } from "./Beta";',
      );
    }
    const entryName = name === "Beta" ? "beta-exports" : name;
    await writeFile(
      path.join(fixture, `${name}.stories.tsx`),
      `import { ${name} } from "./${entryName}";
export default {
  title: "Docgen benchmark/${name}",
  component: ${name},
  tags: ["autodocs"],
};
export const Default = {};
`,
    );
  }
  const tsconfigPath = path.join(dir, "tsconfig.json");
  await writeFile(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
      },
      include: ["stories/**/*.ts", "stories/**/*.tsx"],
    }),
  );
  // Disable Storybook's built-in docgen only in this scratch configuration.
  // Both lanes run the same framework, addons, fixture and TypeScript version.
  await writeFile(
    path.join(dir, "main.mjs"),
    `export default {
  stories: ["./stories/*.stories.tsx"],
  addons: ["@storybook/addon-docs"],
  framework: { name: "@storybook/react-vite", options: {} },
  typescript: { reactDocgen: false },
  async viteFinal(config, { configType }) {
    const { default: docgen } = await import(${JSON.stringify(pathToFileURL(pluginEntry).href)});
    return {
      ...config,
      cacheDir: ${JSON.stringify(path.join(dir, "vite-cache"))} + "-" + (configType ?? "development"),
      plugins: [...(config.plugins ?? []), docgen({
        docgenMode: "native",
        ${strategy === "on-demand" ? 'nativeHmrStrategy: "on-demand",' : ""}
        tsconfigPath: ${JSON.stringify(tsconfigPath)},
        shouldExtractValuesFromUnion: true,
        shouldRemoveUndefinedFromOptional: true,
      })],
    };
  },
};
`,
  );
  return writeProps;
}

async function waitForProp(page, description, waitMs = timeout) {
  const frame = page.frameLocator("#storybook-preview-iframe");
  const row = frame.getByRole("row").filter({
    has: frame.getByText("tone", { exact: true }),
  });
  await row
    .getByText(description, { exact: true })
    .first()
    .waitFor({ state: "visible", timeout: waitMs });
  return frame;
}

async function benchmarkDev(browser, dir, writeProps, hmrTimeoutMs) {
  const context = await browser.newContext();
  const page = await context.newPage();
  let editAt;
  let viteUpdateMs = null;
  let viteUpdateKind = null;
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (editAt === undefined || viteUpdateMs !== null) return;
      try {
        const data = JSON.parse(String(payload));
        const isComponentUpdate =
          data.type === "update" &&
          data.updates?.some(({ path: changed, acceptedPath }) =>
            [changed, acceptedPath].some((value) =>
              value?.endsWith("/Alpha.tsx"),
            ),
          );
        if (isComponentUpdate || data.type === "full-reload") {
          viteUpdateMs = performance.now() - editAt;
          viteUpdateKind = data.type;
        }
      } catch {
        // Other WebSocket channels may not use Vite's JSON update messages.
      }
    });
  });
  const portProbe = await listen(createServer());
  const { origin, port } = portProbe;
  await portProbe.close();
  const startedAt = performance.now();
  const server = startProcess([
    "dev",
    "--ci",
    "--no-open",
    "--disable-telemetry",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--exact-port",
    "--config-dir",
    dir,
  ]);
  try {
    await waitForStorybook(server, origin);
    await page.goto(`${origin}${docsPath("alpha")}`, {
      waitUntil: "domcontentloaded",
      timeout,
    });
    await waitForProp(page, initial);
    const coldDocsMs = performance.now() - startedAt;

    // Prime both dependents before observing the edit to exercise invalidation.
    await page.goto(`${origin}${docsPath("beta")}`, {
      waitUntil: "domcontentloaded",
      timeout,
    });
    await waitForProp(page, initial);
    await page.goto(`${origin}${docsPath("alpha")}`, {
      waitUntil: "domcontentloaded",
      timeout,
    });
    const frame = await waitForProp(page, initial);
    const before = await frame
      .locator("html")
      .evaluate(() => performance.timeOrigin);
    editAt = performance.now();
    await writeProps(edited);
    // No harness navigation or reload is allowed between the write and assertion.
    let sharedEditMs = null;
    let manualRefreshMs = null;
    let sharedEditOutcome;
    try {
      await waitForProp(page, edited, hmrTimeoutMs);
      sharedEditMs = performance.now() - editAt;
      const after = await frame
        .locator("html")
        .evaluate(() => performance.timeOrigin);
      sharedEditOutcome = before === after ? "in-place" : "automatic-reload";
    } catch (error) {
      if (error.name !== "TimeoutError") throw error;
      // An old prop proves staleness rather than an unrelated navigation/render
      // failure. A manual refresh is a separately timed recovery, never an HMR
      // sample. Fail if the compiler's output is still stale after refreshing.
      await waitForProp(page, initial, 1_000);
      assert.notEqual(
        viteUpdateMs,
        null,
        "No matching Vite update reached the preview",
      );
      sharedEditOutcome = "stale";
      const refreshAt = performance.now();
      await page.reload({ waitUntil: "domcontentloaded", timeout });
      await waitForProp(page, edited);
      manualRefreshMs = performance.now() - refreshAt;
    }

    const switchAt = performance.now();
    await page.goto(`${origin}${docsPath("beta")}`, {
      waitUntil: "domcontentloaded",
      timeout,
    });
    await waitForProp(page, edited);
    const secondDocsMs = performance.now() - switchAt;
    return {
      coldDocsMs,
      sharedEditMs,
      secondDocsMs,
      sharedEditOutcome,
      manualRefreshMs,
      viteUpdateMs,
      viteUpdateKind,
    };
  } catch (error) {
    throw new Error(
      `Storybook development benchmark failed.\n${server.log()}`,
      { cause: error },
    );
  } finally {
    await Promise.all([context.close(), server.stop()]);
    await writeProps(initial);
  }
}

const mime = new Map([
  [".css", "text/css"],
  [".html", "text/html"],
  [".js", "text/javascript"],
  [".mjs", "text/javascript"],
  [".json", "application/json"],
  [".svg", "image/svg+xml"],
  [".woff2", "font/woff2"],
  [".png", "image/png"],
]);

async function benchmarkStatic(browser, dir) {
  const output = path.join(dir, "static");
  const start = performance.now();
  const process = startProcess([
    "build",
    "--disable-telemetry",
    "--config-dir",
    dir,
    "--output-dir",
    output,
    "--quiet",
  ]);
  const buildTimeout = setTimeout(() => void process.stop(), timeout);
  try {
    assert.equal(await process.closed, 0, process.log());
  } finally {
    clearTimeout(buildTimeout);
  }
  const staticBuildMs = performance.now() - start;
  const server = await listen(
    createServer(async (request, response) => {
      try {
        const pathname = decodeURIComponent(
          new URL(request.url, "http://localhost").pathname,
        );
        const file = path.resolve(
          output,
          `.${pathname === "/" ? "/index.html" : pathname}`,
        );
        if (
          !file.startsWith(`${output}${path.sep}`) ||
          !(await stat(file)).isFile()
        ) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, {
          "content-type":
            mime.get(path.extname(file)) ?? "application/octet-stream",
        });
        response.end(await readFile(file));
      } catch {
        response.writeHead(404).end();
      }
    }),
  );
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${server.origin}${docsPath("alpha")}`, {
      waitUntil: "domcontentloaded",
      timeout,
    });
    await waitForProp(page, initial);
    return staticBuildMs;
  } finally {
    await context.close();
    await server.close();
  }
}

const supportsOnDemand = async (pluginEntry) => {
  const { default: docgen } = await import(pathToFileURL(pluginEntry).href);
  try {
    docgen({ docgenMode: "native", nativeHmrStrategy: "invalid" });
    return false;
  } catch (error) {
    if (/nativeHmrStrategy/.test(String(error))) return true;
    throw error;
  }
};

const percentile = (values, q) => {
  const sorted = values.toSorted((a, b) => a - b);
  const rank = (sorted.length - 1) * q;
  const lower = Math.floor(rank);
  return (
    sorted[lower] + (sorted[Math.ceil(rank)] - sorted[lower]) * (rank - lower)
  );
};

async function main() {
  const { values } = parseArgs({
    options: {
      iterations: { type: "string", default: "3" },
      modes: { type: "string", default: "auto" },
      output: { type: "string" },
      "compare-plugin-entry": { type: "string" },
      "skip-static": { type: "boolean", default: false },
      "hmr-timeout-ms": { type: "string", default: "5000" },
      "require-automatic-docs": { type: "boolean", default: false },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "Storybook browser benchmark: [--iterations 3] [--modes auto|batch|on-demand|batch,on-demand] [--compare-plugin-entry path/to/dist/index.mjs] [--skip-static] [--hmr-timeout-ms 5000] [--require-automatic-docs] [--output file.json]",
    );
    return;
  }
  const rounds = Number(values.iterations);
  assert(
    Number.isSafeInteger(rounds) && rounds > 0,
    "iterations must be a positive integer",
  );
  const hmrTimeoutMs = Number(values["hmr-timeout-ms"]);
  assert(
    Number.isSafeInteger(hmrTimeoutMs) && hmrTimeoutMs > 0,
    "hmr-timeout-ms must be a positive integer",
  );
  await access(entry);
  const lanes = [];
  const staging = await mkdtemp(path.join(root, ".yarn", "storybook-plugin-"));
  let browser;
  try {
    let selectedEntry = entry;
    let implementation = "working-tree";
    if (values["compare-plugin-entry"]) {
      const candidate = path.resolve(values["compare-plugin-entry"]);
      await access(candidate);
      const staged = path.join(staging, "candidate");
      await cp(path.dirname(candidate), staged, { recursive: true });
      selectedEntry = path.join(staged, path.basename(candidate));
      implementation = "comparison";
    }
    const available = await supportsOnDemand(selectedEntry);
    const modes =
      values.modes === "auto"
        ? available
          ? ["batch", "on-demand"]
          : ["batch"]
        : values.modes.split(",");
    assert(
      modes.length > 0 &&
        modes.every((m) => m === "batch" || m === "on-demand"),
      "Unknown mode",
    );
    assert(
      !modes.includes("on-demand") || available,
      "The selected plugin does not support native on-demand HMR",
    );
    if (values["compare-plugin-entry"]) {
      lanes.push({
        label: "working-tree/batch",
        strategy: "batch",
        pluginEntry: entry,
        samples: [],
      });
    }
    for (const strategy of new Set(modes)) {
      lanes.push({
        label: `${implementation}/${strategy}`,
        strategy,
        pluginEntry: selectedEntry,
        samples: [],
      });
    }

    browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    for (let round = 0; round < rounds; round += 1) {
      for (const lane of [
        ...lanes.slice(round % lanes.length),
        ...lanes.slice(0, round % lanes.length),
      ]) {
        const dir = await mkdtemp(
          path.join(fixtureWorkspace, ".docgen-browser-"),
        );
        console.log(
          `Storybook browser: ${lane.label} round ${round + 1}/${rounds}`,
        );
        try {
          const writeProps = await writeFixture(
            dir,
            lane.strategy,
            lane.pluginEntry,
          );
          const dev = await benchmarkDev(
            browser,
            dir,
            writeProps,
            hmrTimeoutMs,
          );
          const staticBuildMs = values["skip-static"]
            ? null
            : await benchmarkStatic(browser, dir);
          lane.samples.push({ ...dev, staticBuildMs });
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }

    const result = {
      schemaVersion: 1,
      sourceCommit: process.env.GITHUB_SHA ?? null,
      githubRunId: process.env.GITHUB_RUN_ID ?? null,
      storybook: storybook.version,
      typescript: requireFromRoot("typescript71/package.json").version,
      browser: browser.version(),
      node: process.version,
      platform: process.platform,
      iterations: rounds,
      hmrTimeoutMs,
      lanes: lanes.map(({ label, samples }) => ({
        label,
        samples,
        summary: Object.fromEntries(
          [
            "coldDocsMs",
            "sharedEditMs",
            "viteUpdateMs",
            "manualRefreshMs",
            "secondDocsMs",
            "staticBuildMs",
          ].map((metric) => {
            const values = samples
              .map((sample) => sample[metric])
              .filter((value) => value !== null);
            return [
              metric,
              values.length === 0
                ? null
                : {
                    p50: percentile(values, 0.5),
                    p95: percentile(values, 0.95),
                  },
            ];
          }),
        ),
        sharedEditOutcomes: Object.fromEntries(
          ["in-place", "automatic-reload", "stale"].map((outcome) => [
            outcome,
            samples.filter((sample) => sample.sharedEditOutcome === outcome)
              .length,
          ]),
        ),
      })),
    };
    const json = JSON.stringify(result, null, 2);
    console.log(json);
    if (values.output) {
      const output = path.resolve(values.output);
      await mkdir(path.dirname(output), { recursive: true });
      await writeFile(output, `${json}\n`);
    }
    if (values["require-automatic-docs"]) {
      const failures = lanes
        .filter((lane) =>
          lane.samples.some((sample) => sample.sharedEditOutcome === "stale"),
        )
        .map((lane) => lane.label);
      assert.equal(
        failures.length,
        0,
        `Docs stayed stale until manually refreshed: ${failures.join(", ")}`,
      );
    }
  } finally {
    await browser?.close();
    await rm(staging, { recursive: true, force: true });
  }
}

await main();
