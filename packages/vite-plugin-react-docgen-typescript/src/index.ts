import type { Plugin } from "vite";
import { createLegacyBackendFactory } from "./docgen/legacyBackend";
import { createNativeBackendFactory } from "./docgen/nativeBackend";
import type { DocgenComponent } from "./docgen/types";
import { createPlugin } from "./plugin";
import {
  type Options,
  type PublicDynamicModeOptions,
  type PublicLegacyOptions,
  type PublicNativeOptions,
  type PublicOptions,
  resolveDocgenRuntimeMode,
} from "./utils/options";

export type DocgenQueryResult = readonly Omit<
  DocgenComponent,
  "targetExpression"
>[];

export type { DocgenMode } from "./utils/options";

export default function reactDocgenTypescript(
  publicConfig?: PublicLegacyOptions,
): Plugin;
export default function reactDocgenTypescript(
  publicConfig: PublicNativeOptions,
): Plugin;
export default function reactDocgenTypescript(
  publicConfig: PublicDynamicModeOptions,
): Plugin;
export default function reactDocgenTypescript(
  publicConfig: PublicOptions = {},
): Plugin {
  const config = publicConfig as Options;
  const backendFactory =
    resolveDocgenRuntimeMode(config) === "native"
      ? createNativeBackendFactory(config)
      : createLegacyBackendFactory(config);

  return createPlugin(config, backendFactory);
}
