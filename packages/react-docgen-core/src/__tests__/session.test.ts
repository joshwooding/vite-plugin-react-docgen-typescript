import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDocgenSession } from "../index";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const rootDir = mkdtempSync(
    path.join(process.cwd(), ".yarn", "docgen-core-"),
  );
  roots.push(rootDir);
  const write = (file: string, source: string) =>
    writeFileSync(path.join(rootDir, file), source);
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        jsx: "preserve",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
      },
      include: ["*.ts", "*.tsx"],
    }),
  );
  const props = (tone: string) => `export interface Shared {
  /** Current tone: ${tone}. */
  tone?: "base" | "${tone}";
  /** Visible label. */
  label: string;
}`;
  write("shared.ts", props("initial"));
  for (const name of ["First", "Second"]) {
    write(
      `${name}.tsx`,
      `import type { Shared } from "./shared";
type Props = Pick<Shared, "tone" | "label">;
/** ${name} component. */
export function ${name}(props: Props) { return null; }
`,
    );
  }
  write("First.stories.tsx", "export const Primary = {};");
  return { rootDir, props, write };
}

describe("portable native docgen session", () => {
  it("requires a project instead of scanning an unconfigured directory", async () => {
    const { rootDir } = fixture();
    await expect(
      createDocgenSession({
        rootDir,
        compilerSpecifier: "typescript71",
        tsconfigPath: "missing.json",
      }),
    ).rejects.toThrow(/Cannot read docgen tsconfig.*missing\.json/);
  });

  it("returns JSON metadata only for requested components; watches revisions when notified", async () => {
    const { rootDir, props, write } = fixture();
    const session = await createDocgenSession({
      rootDir,
      compilerSpecifier: "typescript71",
    });
    try {
      const first = await session.analyzeFiles([
        "First.tsx",
        "./First.tsx",
        "First.stories.tsx",
      ]);
      expect(first.schemaVersion).toBe(1);
      expect(first.files).toHaveLength(2);
      expect(first.files[0]).toMatchObject({
        status: "ok",
        components: [
          {
            displayName: "First",
            description: "First component.",
            props: {
              label: { required: true, description: "Visible label." },
              tone: {
                required: false,
                type: {
                  name: "enum",
                  value: [{ value: '"base"' }, { value: '"initial"' }],
                },
              },
            },
          },
        ],
      });
      expect(first.files[1]).toMatchObject({
        status: "error",
        error: { name: "NotInProject" },
      });
      if (first.files[0]?.status !== "ok")
        throw new Error("Missing First metadata");
      expect(
        first.files[0].dependencies.map((file) => path.basename(file)),
      ).toContain("shared.ts");

      write("shared.ts", props("changed"));
      const update = session.notifyFileChanged("shared.ts");
      const laterRequest = session.analyzeFiles(["Second.tsx", "First.tsx"]);
      await update;
      const later = await laterRequest;
      expect(
        later.files.map((file) =>
          file.status === "ok"
            ? file.components[0]?.props.tone.description
            : null,
        ),
      ).toEqual(["Current tone: changed.", "Current tone: changed."]);
      expect(later.files[0]).toMatchObject({
        status: "ok",
        components: [
          {
            displayName: "Second",
            props: {
              tone: {
                type: {
                  name: "enum",
                  value: [{ value: '"base"' }, { value: '"changed"' }],
                },
              },
            },
          },
        ],
      });
    } finally {
      await session.close();
    }
    await session.close();
    await expect(session.analyzeFiles(["First.tsx"])).rejects.toThrow("closed");
  });
});
