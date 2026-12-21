// Run after yarn build and yarn exec playwright install chromium.
// CHROMIUM_EXECUTABLE_PATH can point at an existing Chromium binary.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright";
import { createServer } from "vite";

const iterations = Number(process.argv[2] ?? 5);
const generatedComponents = 48;
const docgenMode = process.env.DOCGEN_BENCHMARK_BACKEND ?? "legacy";
assert(["legacy", "native", "project-service"].includes(docgenMode));
const propDescription =
  "The appearance inherited through the exported component.";
const lanes = ["off", "demand", "inline"];

const root = await mkdtemp(
  path.join(process.cwd(), ".docgen-query-benchmark-"),
);
const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH || undefined;
const browser = await chromium.launch({
  executablePath,
  args: executablePath ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
});
const results = [];
let expectedMetadata;
const write = (file, data) => writeFile(path.join(root, file), data);

try {
  await Promise.all([
    write(
      "index.html",
      '<div id="root"></div><script type="module" src="/App.tsx"></script>',
    ),
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx" },
        include: ["*.tsx", "*.ts"],
      }),
    ),
    write(
      "types.ts",
      `export interface Shared {\n/** ${propDescription} */\nappearance?: "solid" | "outline";\n}`,
    ),
    write(
      "index.ts",
      Array.from(
        { length: generatedComponents },
        (_, i) => `export * from "./Button${i}";`,
      ).join("\n"),
    ),
    ...Array.from({ length: generatedComponents }, (_, i) =>
      write(
        `Button${i}.tsx`,
        `
import { createElement } from "react";
import type { Shared } from "./types";
export function Button${i}({ appearance = "solid" }: Shared) {
  return createElement("button", { "data-appearance": appearance }, "Component ready");
}`,
      ),
    ),
  ]);
  for (let i = 0; i < iterations; i++) {
    const rotation = i % lanes.length;
    for (const mode of [
      ...lanes.slice(rotation),
      ...lanes.slice(0, rotation),
    ]) {
      const requestDocs =
        mode === "demand"
          ? '(await import("./Button0.tsx?react-docgen")).default[0]'
          : mode === "inline"
            ? "Button0.__docgenInfo"
            : JSON.stringify({
                props: { appearance: { description: propDescription } },
              });
      await write(
        "App.tsx",
        `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Button0 } from "./index";
const root = createRoot(document.getElementById("root"));
root.render(createElement("div", null, createElement(Button0), createElement("button", {
  id: "open", async onClick() {
    const doc = ${requestDocs};
    window.generatedDocs = doc;
    document.querySelector("#result").textContent = doc.props.appearance.description;
  }
}, "Show docs"), createElement("output", { id: "result" })));
`,
      );
      const phases = [];
      const started = performance.now();
      const plugin =
        mode === "off"
          ? undefined
          : (await import("@joshwooding/vite-plugin-react-docgen-typescript"))
              .default;
      const server = await createServer({
        configFile: false,
        root,
        cacheDir: path.join(root, `vite-${i}-${mode}`),
        logLevel: "silent",
        plugins: plugin
          ? [
              plugin({
                docgenActivation: mode === "demand" ? "on-demand" : "inline",
                docgenMode,
                tsconfigPath: "tsconfig.json",
                include: ["Button*.tsx"],
                shouldExtractValuesFromUnion: true,
                __benchmark: { onPhase: (event) => phases.push(event) },
              }),
            ]
          : [],
        server: { host: "127.0.0.1", port: 0 },
      });
      const page = await browser.newPage();
      try {
        await server.listen();
        const serverMs = performance.now() - started;
        await page.goto(server.resolvedUrls.local[0]);
        await page.getByRole("button", { name: "Component ready" }).waitFor();
        const canvasMs = performance.now() - started;
        const preDocsAnalyses = phases.filter(
          ({ phase }) => phase === "backend-analyze",
        ).length;
        if (mode === "demand") {
          assert.equal(preDocsAnalyses, 0);
          assert.equal(
            phases.some(({ phase }) => phase === "backend-initialize"),
            false,
          );
        }
        const docsStarted = performance.now();
        await page.locator("#open").click();
        await page.getByText(propDescription, { exact: true }).waitFor();
        const docsMs = performance.now() - docsStarted;
        if (mode !== "off") {
          const metadata = await page.evaluate(() => window.generatedDocs);
          expectedMetadata ??= metadata;
          assert.deepEqual(metadata, expectedMetadata);
        }
        const analyses = phases.filter(
          ({ phase }) => phase === "backend-analyze",
        ).length;
        if (mode === "demand") assert.equal(analyses, 1);
        if (mode === "inline")
          assert.equal(preDocsAnalyses, generatedComponents);
        const sample = {
          mode,
          serverMs,
          canvasMs,
          docsMs,
          preDocsAnalyses,
          analyses,
        };
        results.push(sample);
        console.log(JSON.stringify(sample));
      } finally {
        await page.close();
        await server.close();
      }
    }
  }
  for (const mode of lanes) {
    const rows = results.filter((row) => row.mode === mode);
    const medians = Object.fromEntries(
      ["serverMs", "canvasMs", "docsMs"].map((key) => {
        const sorted = rows.map((row) => row[key]).sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return [
          key,
          Math.round(
            sorted.length % 2
              ? sorted[mid]
              : (sorted[mid - 1] + sorted[mid]) / 2,
          ),
        ];
      }),
    );
    console.log("MEDIAN", mode, JSON.stringify(medians));
  }
} finally {
  await browser.close();
  await rm(root, { force: true, recursive: true });
}
