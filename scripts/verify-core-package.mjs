import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const archive = process.argv[2];
if (!archive || !path.isAbsolute(archive)) {
  throw new Error(
    "Pass the absolute path of a packed react-docgen-core tarball",
  );
}

const root = mkdtempSync(path.join(tmpdir(), "react-docgen-standalone-"));
function run(command, args, expected = 0) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    expected,
    `${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout;
}

try {
  const manifest = path.join(root, "package.json");
  writeFileSync(manifest, JSON.stringify({ type: "module", private: true }));
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `file:${archive}`,
    "typescript@7.1.2",
  ]);
  const requireFromConsumer = createRequire(manifest);
  assert.throws(() => requireFromConsumer.resolve("vite"), {
    code: "MODULE_NOT_FOUND",
  });
  assert.throws(
    () =>
      requireFromConsumer.resolve(
        "@joshwooding/vite-plugin-react-docgen-typescript",
      ),
    { code: "MODULE_NOT_FOUND" },
  );
  writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "preserve",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
      },
      include: ["*.tsx", "*.ts"],
    }),
  );
  writeFileSync(
    path.join(root, "base.ts"),
    `export interface Base {
  /** Current density. */
  density?: "compact" | "comfortable";
  privateValue: number;
}`,
  );
  writeFileSync(
    path.join(root, "Button.tsx"),
    `import type { Base } from "./base";
/** Packaged button. */
export const Button = (_props: Pick<Base, "density">) => null;
`,
  );
  const cli = path.join(
    root,
    "node_modules",
    "@joshwooding",
    "react-docgen-core",
    "dist",
    "cli.mjs",
  );
  const out = JSON.parse(run(process.execPath, [cli, "Button.tsx"]));
  assert.equal(out.schemaVersion, 1);
  const [file] = out.files;
  assert.equal(file.status, "ok");
  const [component] = file.components;
  assert.equal(component.displayName, "Button");
  assert.equal(component.description, "Packaged button.");
  assert.deepEqual(Object.keys(component.props), ["density"]);
  assert.equal(component.props.density.description, "Current density.");
  assert.deepEqual(component.props.density.type.value, [
    { value: '"compact"' },
    { value: '"comfortable"' },
  ]);
  assert(
    file.dependencies.some(
      (dependency) => path.basename(dependency) === "base.ts",
    ),
  );

  const dependency = path.join(root, "node_modules", "fixture-props");
  mkdirSync(dependency);
  writeFileSync(
    path.join(dependency, "package.json"),
    JSON.stringify({ name: "fixture-props", types: "index.d.ts" }),
  );
  writeFileSync(
    path.join(dependency, "index.d.ts"),
    'export interface Props { density?: "compact" | "comfortable" }',
  );
  writeFileSync(
    path.join(root, "External.tsx"),
    'import type { Props } from "fixture-props"; export const External = (_props: Props) => null;',
  );
  const filtered = JSON.parse(run(process.execPath, [cli, "External.tsx"]));
  assert.deepEqual(filtered.files[0].components[0].props, {});
  const included = JSON.parse(
    run(process.execPath, [cli, "--include-dependency-props", "External.tsx"]),
  );
  assert.deepEqual(included.files[0].components[0].props.density.type.value, [
    { value: '"compact"' },
    { value: '"comfortable"' },
  ]);

  const mixed = JSON.parse(
    run(process.execPath, [cli, "Button.tsx", "Missing.tsx"], 1),
  );
  assert.deepEqual(
    mixed.files.map(({ status }) => status),
    ["ok", "error"],
  );

  writeFileSync(
    path.join(root, "consumer.ts"),
    `import {
    createDocgenSession,
    type DocgenManifest,
  } from "@joshwooding/react-docgen-core";
  const session = await createDocgenSession();
  const manifest: DocgenManifest = await session.analyzeFiles(["Button.tsx"]);
  console.log(manifest.schemaVersion);
  await session.close();
`,
  );
  const compilerDirectory = path.dirname(
    requireFromConsumer.resolve("typescript/package.json"),
  );
  run(process.execPath, [
    path.join(compilerDirectory, "bin", "tsc"),
    "--ignoreConfig",
    "--noEmit",
    "--module",
    "nodenext",
    "consumer.ts",
  ]);
  console.log(
    "Core CLI, inherited props, mixed exit status and consumer types passed without Vite.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
