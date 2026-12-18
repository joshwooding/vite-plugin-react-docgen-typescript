import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_TOPOLOGIES,
  runImportedTypeHmrContract,
} from "./support/importedTypeHmrContract";

afterEach(() => vi.unstubAllEnvs());

describe("native on-demand HMR", () => {
  it.each(CONTRACT_TOPOLOGIES)(
    "updates imported props in %s",
    async (topology) => {
      vi.stubEnv("VITE_RDT_NATIVE_TYPESCRIPT_PACKAGE", "typescript71");
      vi.resetModules();
      const { default: createPlugin } = await import("../index");
      const result = await runImportedTypeHmrContract({
        label: `${topology} / native on-demand`,
        options: {
          docgenMode: "native",
          nativeHmrStrategy: "on-demand",
          exclude: [],
          include:
            topology === "project-reference"
              ? ["../ui/**/*.tsx"]
              : ["src/**/*.tsx"],
          shouldExtractValuesFromUnion: true,
          tsconfigPath: "tsconfig.json",
        },
        pluginFactory: createPlugin,
        rowKey: `${topology}:native-on-demand`,
        topology,
      });
      expect(result.infrastructureErrors).toEqual([]);
      expect(result.hotErrorPayloads).toEqual([]);
      expect(result.allHardControlsPass).toBe(true);
      expect(result.semanticFailures).toEqual([]);
    },
    60_000,
  );
});
