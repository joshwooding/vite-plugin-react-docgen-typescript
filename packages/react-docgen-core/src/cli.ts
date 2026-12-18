#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createDocgenSession } from "./index";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string", short: "p" },
      compiler: { type: "string" },
      "include-dependency-props": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: react-docgen-core [--project tsconfig.json] [--compiler typescript] [--include-dependency-props] Component.tsx [...]",
    );
    return;
  }
  if (positionals.length === 0) {
    throw new Error("Pass at least one TSX file. Use --help for options.");
  }
  const session = await createDocgenSession({
    compilerSpecifier: values.compiler,
    tsconfigPath: values.project,
    includeDependencyProps: values["include-dependency-props"],
  });
  try {
    const manifest = await session.analyzeFiles(positionals);
    console.log(JSON.stringify(manifest, null, 2));
    if (manifest.files.some((file) => file.status === "error"))
      process.exitCode = 1;
  } finally {
    await session.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
