import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "vite";
import { expect, it, vi } from "vitest";
import createPlugin from "../index";
import { runTransformHook } from "./support/pluginHooks";

it("rebuilds docgen after component and type-only edits and disposes on watcher close", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(path.join(tmpdir(), "vite-rdt-build-watch-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const entry = path.join(root, "Button.tsx");
  const types = path.join(root, "props.ts");
  const output = path.join(root, "dist/button.mjs");
  const writeComponent = (name: string) =>
    writeFileSync(
      entry,
      `import type { Props } from "./props";
export const Button = (props: Props & { ${name}: string }) => null;`,
    );
  writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { jsx: "preserve", types: [] } }),
  );
  writeFileSync(types, "export interface Props { initialShared: boolean }");
  writeComponent("initialLocal");
  const plugin = createPlugin();
  const watcher = await build({
    build: {
      lib: { entry, fileName: () => "button.mjs", formats: ["es"] },
      watch: {},
    },
    configFile: false,
    logLevel: "silent",
    plugins: [plugin],
    root,
  });
  if (!("on" in watcher)) throw new Error("Expected Vite build watcher");
  let completed = 0;
  let error: Error | undefined;
  watcher.on("event", (event) => {
    if (event.code === "ERROR") error = event.error;
    if (event.code === "END") completed += 1;
  });
  const readBuild = async (expectedBuild: number) => {
    await vi.waitUntil(() => error || completed >= expectedBuild, {
      timeout: 15_000,
    });
    if (error) throw error;
    return readFileSync(output, "utf8");
  };

  try {
    const initial = await readBuild(1);
    expect(initial).toContain("__docgenInfo");
    expect(initial).toContain("initialLocal");
    expect(initial).toContain("initialShared");
    writeComponent("editedLocal");
    const changed = await readBuild(2);
    expect(changed).toContain("editedLocal");
    expect(changed).not.toContain("initialLocal");
    writeFileSync(types, "export interface Props { editedShared: boolean }");
    const refreshed = await readBuild(3);
    expect(refreshed).toContain("editedLocal");
    expect(refreshed).toContain("editedShared");
    expect(refreshed).not.toContain("initialShared");
  } finally {
    await watcher.close();
  }
  await expect(
    runTransformHook(
      plugin,
      { warn: vi.fn() },
      readFileSync(entry, "utf8"),
      entry,
    ),
  ).rejects.toThrow("Docgen plugin is shutting down");
}, 60_000);
