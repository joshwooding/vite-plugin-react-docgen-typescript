import { createRequire } from "node:module";
import { isFileSystemCacheEnabled } from "../utils/cache";
import type { Options } from "../utils/options";
import type { DocgenBackendFactory } from "./backend";
import { createLegacyBackendFactory } from "./legacyBackend";
import { createNativeBackendFactory } from "./nativeBackend";

const requirePeer = createRequire(import.meta.url);

const readPeerVersion = (): string | undefined => {
  try {
    // Read the plugin's installed peer metadata without importing a compiler.
    // Do not infer a different TypeScript instance from a workspace root.
    const manifest: unknown = requirePeer("typescript/package.json");
    return manifest !== null &&
      typeof manifest === "object" &&
      "version" in manifest &&
      typeof manifest.version === "string"
      ? manifest.version
      : undefined;
  } catch {
    // The existing legacy path is responsible for its missing-peer diagnostic.
    return undefined;
  }
};

const hasStableNativeEntryPoints = () => {
  try {
    requirePeer.resolve("typescript/sync");
    requirePeer.resolve("typescript/ast");
    return true;
  } catch {
    return false;
  }
};

const canSelectNative = (options: Options, version?: string) => {
  // Only the stable 7.1+ native line; older native releases do not expose
  // this API. Never switch a JS compiler installation to a different package.
  const stableV7 =
    typeof version === "string" && /^7\.[1-9]\d*\.\d+$/.test(version);
  return (
    stableV7 &&
    options.compilerOptions === undefined &&
    options.componentNameResolver === undefined &&
    options.customComponentTypes === undefined &&
    typeof options.propFilter !== "function" &&
    !isFileSystemCacheEnabled(options.fileSystemCache) &&
    !Object.hasOwn(options, "EXPERIMENTAL_useWatchProgram") &&
    !Object.hasOwn(options, "EXPERIMENTAL_useProjectService") &&
    hasStableNativeEntryPoints()
  );
};

export function createDefaultBackendFactory(
  config: Options,
): DocgenBackendFactory {
  let selected: DocgenBackendFactory | undefined;
  const get = () =>
    (selected ??= canSelectNative(config, readPeerVersion())
      ? createNativeBackendFactory({ ...config, docgenMode: "native" })
      : createLegacyBackendFactory(config));
  return {
    create(context) {
      return get().create(context);
    },
    describe(context) {
      return get().describe(context);
    },
  };
}
