import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OutputChunk, RolldownOutput } from "rolldown";
import { build, createBuilder } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import reactDocgenTypescript from "../index";

const componentSource = (description: string) => `
interface ButtonProps {
  /** ${description} */
  label: string;
}

export const Button = ({ label }: ButtonProps) => label;
`;

const getCode = (output: RolldownOutput) =>
  output.output
    .filter((file): file is OutputChunk => file.type === "chunk")
    .map(({ code }) => code)
    .join("\n");

describe("repeated builds with one plugin instance", () => {
  let root: string;
  let componentFile: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "vite-rdt-builds-"));
    mkdirSync(path.join(root, "src"));
    componentFile = path.join(root, "src/Button.tsx");
    writeFileSync(componentFile, componentSource("The first label"));
    writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { jsx: "react-jsx" },
        include: ["src"],
      }),
    );
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  const createConfig = () => ({
    build: {
      lib: { entry: componentFile, formats: ["es" as const] },
      minify: false,
      write: false,
    },
    configFile: false as const,
    logLevel: "silent" as const,
    plugins: [reactDocgenTypescript()],
    root,
  });

  it("documents components in consecutive builds", async () => {
    const config = createConfig();

    for (let index = 0; index < 2; index += 1) {
      const [output] = (await build(config)) as RolldownOutput[];
      expect(getCode(output)).toContain("The first label");
    }
  }, 30_000);

  it("documents components in every environment of an app build", async () => {
    const config = createConfig();
    const builder = await createBuilder({
      ...config,
      builder: { sharedConfigBuild: true, sharedPlugins: true },
      environments: { ssr: {} },
    });

    for (const environment of Object.values(builder.environments)) {
      const result = await builder.build(environment);
      const [output] = [result].flat() as RolldownOutput[];
      expect(getCode(output)).toContain("The first label");
    }
  }, 30_000);

  it("stays open while another environment is still building", async () => {
    const plugin = reactDocgenTypescript();
    const callHook = (
      name: "buildEnd" | "buildStart" | "closeBundle",
      environment: string,
    ) =>
      (plugin[name] as (this: unknown) => Promise<void>).call({
        environment: { name: environment },
      });
    const transform = plugin.transform as {
      handler(this: unknown, code: string, id: string): Promise<unknown>;
    };

    await (plugin.configResolved as (config: unknown) => Promise<void>)({
      command: "build",
      plugins: [],
      root,
    });
    await callHook("buildStart", "client");
    await callHook("buildStart", "ssr");
    await callHook("buildEnd", "client");
    await callHook("closeBundle", "client");

    const result = await transform.handler.call(
      { addWatchFile() {}, warn() {} },
      componentSource("The first label"),
      componentFile,
    );
    expect(JSON.stringify(result)).toContain("The first label");

    await callHook("buildEnd", "ssr");
  });
});
