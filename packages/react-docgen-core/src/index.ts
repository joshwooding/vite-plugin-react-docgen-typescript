import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
// Keep one extractor while establishing the standalone consumer contract. The
// core bundle does not import Vite or install the Vite adapter at runtime.
import type { AnalyzeResult } from "../../vite-plugin-react-docgen-typescript/src/docgen/backend";
import { toBackendErrorRecord } from "../../vite-plugin-react-docgen-typescript/src/docgen/backend";
import {
  createNativeBackendFactory,
  type NativeBackendLoaders,
} from "../../vite-plugin-react-docgen-typescript/src/docgen/nativeBackend";
import { normalizeBoundaryPath } from "../../vite-plugin-react-docgen-typescript/src/docgen/pathIdentity";

export type {
  DocgenComponent,
  DocgenParent,
  DocgenProp,
  DocgenPropType,
} from "../../vite-plugin-react-docgen-typescript/src/docgen/types";

export interface DocgenSessionOptions {
  rootDir?: string;
  tsconfigPath?: string;
  /** Package name resolved relative to rootDir, e.g. "typescript" or an alias. */
  compilerSpecifier?: string;
  /** Include props declared in dependencies, omitted by default. */
  includeDependencyProps?: boolean;
}

export type FileResult =
  | {
      readonly status: "ok";
      readonly filePath: string;
      readonly components: Extract<
        AnalyzeResult,
        { status: "ok" }
      >["components"];
      readonly dependencies: readonly string[];
    }
  | {
      readonly status: "error";
      readonly filePath: string;
      readonly error: { readonly name: string; readonly message: string };
    };

export interface DocgenManifest {
  readonly schemaVersion: 1;
  readonly files: readonly FileResult[];
}

export interface DocgenSession {
  /** Accepts paths relative to rootDir; does not analyze other files eagerly. */
  analyzeFiles(paths: readonly string[]): Promise<DocgenManifest>;
  /** Notify after the filesystem edit. The next request reads the new revision. */
  notifyFileChanged(
    filePath: string,
    kind?: "change" | "create" | "delete",
  ): Promise<void>;
  close(): Promise<void>;
}

const fileSelection = {
  include: ["**/*.tsx"],
  exclude: ["**/*.stories.tsx", "**/*.story.tsx"],
  hasIncludes: true,
  matchesDocgenFile(filePath: string) {
    return filePath.endsWith(".tsx") && !/\.stor(?:y|ies)\.tsx$/.test(filePath);
  },
};

const compilerLoaders = (
  rootDir: string,
  specifier: string,
): NativeBackendLoaders => {
  const requireFromProject = createRequire(path.join(rootDir, "package.json"));
  const load = (entry: "ast" | "sync") =>
    import(
      pathToFileURL(requireFromProject.resolve(`${specifier}/${entry}`)).href
    );
  return {
    loadAst: () => load("ast"),
    loadSync: () => load("sync"),
  };
};

export async function createDocgenSession(
  options: DocgenSessionOptions = {},
): Promise<DocgenSession> {
  const rootDir = normalizeBoundaryPath(options.rootDir ?? process.cwd());
  const compilerSpecifier = options.compilerSpecifier ?? "typescript";
  const tsconfigPath = path.resolve(
    rootDir,
    options.tsconfigPath ?? "tsconfig.json",
  );
  // Keep the standalone API request-driven. Without a tsconfig the plugin's
  // fallback scans every TSX file under the root to build an inferred program.
  const configInfo = await stat(tsconfigPath).catch((error: unknown) => {
    throw new Error(`Cannot read docgen tsconfig "${tsconfigPath}"`, {
      cause: error,
    });
  });
  if (!configInfo.isFile()) {
    throw new Error(`Docgen tsconfig is not a file: "${tsconfigPath}"`);
  }
  const backend = await createNativeBackendFactory(
    {
      docgenMode: "native",
      tsconfigPath,
      ...(options.includeDependencyProps ? { propFilter: () => true } : {}),
      shouldExtractValuesFromUnion: true,
      shouldRemoveUndefinedFromOptional: true,
    },
    compilerLoaders(rootDir, compilerSpecifier),
  ).create({ rootDir, selection: fileSelection });

  let revision = 0;
  let tail: Promise<void> = Promise.resolve();
  let closed: Promise<void> | undefined;
  const resolvePath = (filePath: string) =>
    normalizeBoundaryPath(path.resolve(rootDir, filePath));

  function enqueue<T>(action: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error("Docgen session is closed"));
    const result = tail.then(action);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return {
    analyzeFiles(paths) {
      // Capture the caller's request even if they mutate their array later.
      const requested = [...new Set(paths.map(resolvePath))];
      return enqueue(async () => {
        if (requested.length === 0) return { schemaVersion: 1, files: [] };
        const project = await backend.initialize();
        const members = new Set(project.docgenFiles);
        const files = new Map<string, FileResult>();
        const inputs: { fileName: string; source: string; revision: number }[] =
          [];
        for (let offset = 0; offset < requested.length; offset += 32) {
          const sources = await Promise.all(
            requested.slice(offset, offset + 32).map(async (filePath) => {
              if (!members.has(filePath)) {
                files.set(filePath, {
                  status: "error",
                  filePath,
                  error: {
                    name: "NotInProject",
                    message:
                      "File is not a docgen source in the configured project.",
                  },
                });
                return undefined;
              }
              try {
                return {
                  fileName: filePath,
                  source: await readFile(filePath, "utf8"),
                  revision,
                };
              } catch (error) {
                files.set(filePath, {
                  status: "error",
                  filePath,
                  error: toBackendErrorRecord(error),
                });
                return undefined;
              }
            }),
          );
          for (const source of sources) {
            if (source) inputs.push(source);
          }
        }
        const results = backend.analyzeMany
          ? await backend.analyzeMany(inputs)
          : await Promise.all(inputs.map((input) => backend.analyze(input)));
        if (results.length !== inputs.length) {
          throw new Error(
            "The docgen compiler returned the wrong number of results",
          );
        }
        for (const [index, file] of inputs.entries()) {
          const result = results[index];
          files.set(
            file.fileName,
            result.status === "ok"
              ? {
                  status: "ok",
                  filePath: file.fileName,
                  components: result.components,
                  dependencies: result.dependencies,
                }
              : {
                  status: "error",
                  filePath: file.fileName,
                  error: result.error,
                },
          );
        }
        return {
          schemaVersion: 1,
          files: requested.map((filePath) => {
            const result = files.get(filePath);
            if (!result) throw new Error(`No docgen result for ${filePath}`);
            return result;
          }),
        };
      });
    },

    notifyFileChanged(filePath, kind = "change") {
      const fileName = resolvePath(filePath);
      return enqueue(async () => {
        const nextRevision = revision + 1;
        const change =
          kind === "delete"
            ? { fileName, kind, revision: nextRevision }
            : {
                fileName,
                kind,
                revision: nextRevision,
                source: await readFile(fileName, "utf8"),
              };

        const result = await backend.update({
          affectedComponentFiles: [],
          change,
        });
        if (result.status === "pending") await result.ready;
        revision = nextRevision;
      });
    },

    close() {
      closed ??= tail.then(() => backend.dispose());
      return closed;
    },
  };
}
