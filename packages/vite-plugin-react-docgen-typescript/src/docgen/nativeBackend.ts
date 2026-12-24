import { existsSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type {
  BindingElement,
  Node as NativeNode,
  SourceFile as NativeSourceFile,
} from "typescript71/ast";
import type {
  API as NativeApi,
  Checker as NativeChecker,
  Program as NativeProgram,
  Project as NativeProject,
  APIRequestGenerator as NativeRequestGenerator,
  Snapshot as NativeSnapshot,
  Symbol as NativeSymbol,
  Type as NativeType,
  RawCompilerOptions,
  SyntheticProjectId,
} from "typescript71/sync";
import { createDependencyVersionFingerprint } from "../utils/cache";
import { defaultPropFilter } from "../utils/filter";
import type { Options } from "../utils/options";
import type {
  AnalyzeInput,
  AnalyzeResult,
  BackendDescriptor,
  BackendFileSelection,
  BackendProjectState,
  DocgenBackend,
  DocgenBackendFactory,
  FileUpdateResult,
  ResetCompletion,
} from "./backend";
import { toBackendErrorRecord } from "./backend";
import { normalizeBoundaryPath } from "./pathIdentity";
import { isSupportedRuntimeTargetExpression } from "./runtimeTarget";
import type {
  DocgenComponent,
  DocgenJsonValue,
  DocgenParent,
  DocgenProp,
  DocgenPropType,
} from "./types";

type NativeSyncModule = typeof import("typescript71/sync");
type NativeAstModule = typeof import("typescript71/ast");

interface NativeFileChanges {
  changed?: string[];
  created?: string[];
  deleted?: string[];
}

// The older prerelease API maintains a session-wide current snapshot.
type LegacyNativeApi = Omit<NativeApi, "createProgram"> & {
  updateSnapshot(changes: {
    openProjects?: readonly string[];
    closeProjects?: readonly string[];
    fileChanges?: NativeFileChanges;
  }): NativeSnapshot;
  createProgram(
    rootFiles: readonly string[],
    options: { compilerOptions: RawCompilerOptions },
    previousProgram?: NativeProgram,
    fileChanges?: NativeFileChanges,
  ): NativeProgram;
};

type LegacyNativeApiConstructor = new (options: {
  cwd: string;
  fs: { readFile(fileName: string): string | undefined };
}) => LegacyNativeApi;

interface InstrumentableNativeClient {
  apiRequest(method: string, params?: unknown): unknown;
  apiRequestBinary(method: string, params?: unknown): Uint8Array | undefined;
}

interface NativeRequestProfile {
  readonly batchRequestCount: number;
  readonly batchedLogicalRequestCount: number;
  readonly logicalMethods: Readonly<Record<string, number>>;
  readonly logicalRequestCount: number;
  readonly maxBatchSize: number;
  readonly physicalMethods: Readonly<Record<string, number>>;
  readonly physicalRequestCount: number;
}

interface NativeExtractionResult {
  readonly components: readonly DocgenComponent[];
  readonly dependencies: ReadonlySet<string>;
}

export interface NativeBackendLoaders {
  loadAst(): Promise<NativeAstModule>;
  loadSync(): Promise<NativeSyncModule>;
}

const NATIVE_TYPESCRIPT_PACKAGE =
  process.env.VITE_RDT_NATIVE_TYPESCRIPT_PACKAGE ?? "typescript";
const TYPESCRIPT_FILE_PATTERN = /\.[cm]?[jt]sx?$/;
const NODE_MODULES_SEGMENT_PATTERN = /(?:^|[\\/])node_modules(?:[\\/]|$)/i;
const IDENTIFIER_PATTERN = /^[$A-Z_a-z][$\w]*$/;
const MAX_NATIVE_ANALYSIS_BATCH_SIZE = 256;
const MIN_PROJECT_WARMUP_FILES = 8;
const NATIVE_BATCH_SIZE = 48;
const WIDE_PROPS_BATCH_SIZE = 16;
const WIDE_PROPS_THRESHOLD = 64;

const incrementRequestCount = (counts: Map<string, number>, method: string) => {
  counts.set(method, (counts.get(method) ?? 0) + 1);
};

const toSortedRecord = (counts: ReadonlyMap<string, number>) =>
  Object.fromEntries(
    [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)),
  );

const createNativeRequestProfiler = (api: NativeApi) => {
  const client = (
    api as unknown as { readonly client?: InstrumentableNativeClient }
  ).client;
  if (!client) {
    throw new Error(
      "TypeScript's native API client is unavailable for benchmark profiling",
    );
  }

  const logicalMethods = new Map<string, number>();
  const physicalMethods = new Map<string, number>();
  let batchRequestCount = 0;
  let batchedLogicalRequestCount = 0;
  let logicalRequestCount = 0;
  let maxBatchSize = 0;
  let physicalRequestCount = 0;

  const recordRequest = (method: string, params: unknown) => {
    physicalRequestCount += 1;
    incrementRequestCount(physicalMethods, method);
    if (
      method === "batchRequests" &&
      params !== null &&
      typeof params === "object" &&
      "requests" in params &&
      Array.isArray(params.requests)
    ) {
      batchRequestCount += 1;
      batchedLogicalRequestCount += params.requests.length;
      logicalRequestCount += params.requests.length;
      maxBatchSize = Math.max(maxBatchSize, params.requests.length);
      for (const request of params.requests) {
        if (
          request !== null &&
          typeof request === "object" &&
          "method" in request &&
          typeof request.method === "string"
        ) {
          incrementRequestCount(logicalMethods, request.method);
        }
      }
      return;
    }
    logicalRequestCount += 1;
    incrementRequestCount(logicalMethods, method);
  };

  const originalApiRequest = client.apiRequest.bind(client);
  client.apiRequest = (method, params) => {
    recordRequest(method, params);
    return originalApiRequest(method, params);
  };
  const originalApiRequestBinary = client.apiRequestBinary.bind(client);
  client.apiRequestBinary = (method, params) => {
    recordRequest(method, params);
    return originalApiRequestBinary(method, params);
  };

  const reset = () => {
    batchRequestCount = 0;
    batchedLogicalRequestCount = 0;
    logicalMethods.clear();
    logicalRequestCount = 0;
    maxBatchSize = 0;
    physicalMethods.clear();
    physicalRequestCount = 0;
  };

  return {
    reset,
    snapshot: (): NativeRequestProfile => ({
      batchRequestCount,
      batchedLogicalRequestCount,
      logicalMethods: toSortedRecord(logicalMethods),
      logicalRequestCount,
      maxBatchSize,
      physicalMethods: toSortedRecord(physicalMethods),
      physicalRequestCount,
    }),
  };
};

const toTypeScriptPath = (fileName: string) => fileName.replaceAll("\\", "/");

const trimDeclarationFileName = (fileName: string) => {
  const normalizedFileName = path.normalize(fileName);
  const root = path.parse(process.cwd()).root;
  let parent = process.cwd();

  do {
    if (normalizedFileName.startsWith(parent)) {
      return toTypeScriptPath(
        path.relative(path.dirname(parent), normalizedFileName),
      );
    }
    parent = path.dirname(parent);
  } while (parent !== root);

  return toTypeScriptPath(fileName);
};

const getDefaultComponentName = (fileName: string) => {
  const baseName = path.basename(fileName, path.extname(fileName));
  const candidate =
    baseName === "index" ? path.basename(path.dirname(fileName)) : baseName;
  return (
    candidate.replace(/^[^A-Z]*/gi, "").replace(/[^A-Z0-9]*/gi, "") ||
    "DefaultName"
  );
};

const importNativeModule = async (moduleName: "ast" | "sync") => {
  try {
    return await import(`${NATIVE_TYPESCRIPT_PACKAGE}/${moduleName}`);
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
    ) {
      // Older 7.1 prereleases expose the same API under unstable/*.
      return import(`${NATIVE_TYPESCRIPT_PACKAGE}/unstable/${moduleName}`);
    }
    throw error;
  }
};

const defaultLoaders: NativeBackendLoaders = {
  async loadAst() {
    return (await importNativeModule("ast")) as NativeAstModule;
  },
  async loadSync() {
    return (await importNativeModule("sync")) as NativeSyncModule;
  },
};

const assertNativeCapabilities = (sync: NativeSyncModule) => {
  const missing = [
    typeof sync.API === "function" ? undefined : "API",
    typeof sync.Checker === "function" ? undefined : "Checker",
    typeof sync.Program === "function" ? undefined : "Program",
    typeof sync.SymbolFlags === "object" ? undefined : "SymbolFlags",
    typeof sync.TypeFlags === "object" ? undefined : "TypeFlags",
  ].filter((name): name is string => name !== undefined);

  if (missing.length > 0) {
    throw new Error(
      `TypeScript's native API is missing required capabilities: ${missing.join(", ")}. ` +
        'Install TypeScript 7.1 or later and use docgenMode: "native".',
    );
  }

  const apiPrototype = sync.API.prototype;
  const hasApiMethod = (name: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(apiPrototype, name);
    return (
      typeof descriptor?.get === "function" ||
      typeof descriptor?.value === "function"
    );
  };
  const missingApiMethods = [
    typeof apiPrototype.batch === "function" ? undefined : "API.batch()",
    hasApiMethod("createProgram") ? undefined : "API.createProgram()",
    hasApiMethod("runWithTemporaryFileUpdate")
      ? undefined
      : "API.runWithTemporaryFileUpdate()",
    hasApiMethod("createSnapshot") || hasApiMethod("updateSnapshot")
      ? undefined
      : "API.createSnapshot()",
  ].filter((name): name is string => name !== undefined);

  if (missingApiMethods.length > 0) {
    throw new Error(
      `TypeScript's native API is too old; missing ${missingApiMethods.join(", ")}. ` +
        "Install TypeScript 7.1 or later.",
    );
  }
};

const loadNativeModules = async (loaders: NativeBackendLoaders) => {
  try {
    const [sync, ast] = await Promise.all([
      loaders.loadSync(),
      loaders.loadAst(),
    ]);
    assertNativeCapabilities(sync);
    return { ast, sync };
  } catch (cause) {
    const error = new Error(
      "Native docgen mode requires TypeScript 7.1's experimental JavaScript API " +
        'at "typescript/sync". Install typescript@^7.1.2 or select a non-native docgen mode.',
    );
    error.cause = cause;
    throw error;
  }
};

const resolveTsconfigPath = (rootDir: string, tsconfigPath: string) =>
  path.isAbsolute(tsconfigPath)
    ? normalizeBoundaryPath(tsconfigPath)
    : normalizeBoundaryPath(path.resolve(rootDir, tsconfigPath));

const discoverReferencedConfigs = (
  api: NativeApi,
  rootConfigPath: string,
): readonly string[] => {
  const discovered: string[] = [];
  const pending = [rootConfigPath];
  const visited = new Set<string>();

  while (pending.length > 0) {
    const configPath = normalizeBoundaryPath(pending.pop() as string);
    if (visited.has(configPath)) continue;
    visited.add(configPath);
    discovered.push(configPath);

    const parsed = api.parseConfigFile(configPath);
    for (const reference of parsed.projectReferences ?? []) {
      const referencedConfig = normalizeBoundaryPath(
        reference.path.toLowerCase().endsWith(".json")
          ? reference.path
          : path.join(reference.path, "tsconfig.json"),
      );
      if (!visited.has(referencedConfig)) pending.push(referencedConfig);
    }
  }

  return discovered;
};

const discoverDocgenFiles = async (
  rootDir: string,
  selection: BackendFileSelection,
) => {
  if (!selection.hasIncludes) return [];
  const { globSync } = await import("tinyglobby");
  const files = new Set<string>();

  for (const pattern of selection.include) {
    for (const fileName of globSync(pattern, {
      absolute: true,
      cwd: rootDir,
      onlyFiles: true,
    })) {
      const normalizedFileName = normalizeBoundaryPath(fileName);
      if (selection.matchesDocgenFile(normalizedFileName)) {
        files.add(normalizedFileName);
      }
    }
  }

  return [...files].sort();
};

const tagsToRecord = (
  tags: readonly { readonly name: string; readonly text?: string }[],
): Readonly<Record<string, DocgenJsonValue>> => {
  const result: Record<string, DocgenJsonValue> = {};
  for (const tag of tags) {
    const value = tag.text?.trim() ?? "";
    const previous = result[tag.name];
    result[tag.name] =
      typeof previous === "string" && previous.length > 0
        ? `${previous}\n${value}`
        : value;
  }
  return result;
};

const getNodeName = (node: NativeNode | undefined): string | undefined => {
  if (!node || !("name" in node)) return undefined;
  const name = node.name;
  return name && typeof name === "object" && "getText" in name
    ? (name as NativeNode).getText()
    : undefined;
};

const getLocalRuntimeTarget = ({
  ast,
  componentSymbol,
  exportSymbol,
  project,
  sourceFile,
}: {
  ast: NativeAstModule;
  componentSymbol: NativeSymbol;
  exportSymbol: NativeSymbol;
  project: NativeProject;
  sourceFile: NativeSourceFile;
}): string | undefined => {
  for (const declaration of [
    ...componentSymbol.declarations,
    ...exportSymbol.declarations,
  ]) {
    const node = declaration.resolve(project);
    if (!node) continue;
    const declarationFile = node.getSourceFile();
    if (
      declarationFile !== sourceFile &&
      normalizeBoundaryPath(declarationFile.fileName) !==
        normalizeBoundaryPath(sourceFile.fileName)
    ) {
      continue;
    }

    let target: string | undefined;
    if (ast.isVariableDeclaration(node) || ast.isFunctionDeclaration(node)) {
      target = getNodeName(node);
    } else if (ast.isExportSpecifier(node)) {
      const exportDeclaration = node.parent.parent;
      if (
        ast.isExportDeclaration(exportDeclaration) &&
        !exportDeclaration.moduleSpecifier
      ) {
        target = node.propertyName?.getText() ?? node.name.getText();
      }
    }

    if (target && isSupportedRuntimeTargetExpression(target)) return target;
  }

  return undefined;
};

const resolveDeclaration = (
  symbol: NativeSymbol,
  project: NativeProject,
): NativeNode | undefined =>
  symbol.valueDeclaration?.resolve(project) ??
  symbol.declarations[0]?.resolve(project);

const resolveExportSymbol = (
  symbol: NativeSymbol,
  checker: NativeChecker,
  symbolFlags: NativeSyncModule["SymbolFlags"],
) => {
  if ((symbol.flags & symbolFlags.Alias) === 0) return symbol;
  try {
    return checker.getAliasedSymbol(symbol);
  } catch {
    return symbol;
  }
};

const getPropEntries = function* (
  propsType: NativeType,
  project: NativeProject,
  sync: NativeSyncModule,
) {
  const { checker } = project;
  const common = yield* checker.getPropertiesOfType.gen(propsType);
  const entries: {
    declaration: NativeNode;
    symbol: NativeSymbol;
    variantOnly: boolean;
  }[] = [];
  const add = (symbol: NativeSymbol, variantOnly: boolean) => {
    const declaration = resolveDeclaration(symbol, project);
    if (declaration) entries.push({ declaration, symbol, variantOnly });
  };
  for (const symbol of common) add(symbol, false);
  if (propsType.isUnionType()) {
    // Keep the checker's merged types and optionality for common keys.
    // Other keys need each variant's declaration for dependency tracking.
    const commonNames = new Set(common.map(({ name }) => name));
    const members = yield* propsType.getTypes.gen();
    const variants = yield* sync.all(
      ...members.map((member) => checker.getPropertiesOfType.gen(member)),
    );
    for (const variant of variants) {
      for (const symbol of variant) {
        if (!commonNames.has(symbol.name)) add(symbol, true);
      }
    }
  }
  return entries;
};

const getDeclarationParents = (
  declarations: NativeSymbol["declarations"],
  project: NativeProject,
  fallbackName: string,
): readonly DocgenParent[] => {
  const parents = new Map<string, DocgenParent>();

  for (const declaration of declarations) {
    const node = declaration.resolve(project);
    const fileName = trimDeclarationFileName(
      node?.getSourceFile().fileName ?? declaration.path,
    );
    const name = getNodeName(node?.parent) ?? fallbackName;
    parents.set(`${fileName}\0${name}`, { fileName, name });
  }

  return [...parents.values()];
};

const getTypeDeclarationText = (
  type: NativeType,
  symbol: NativeSymbol,
  project: NativeProject,
): string | undefined => {
  const declaration = resolveDeclaration(symbol, project);
  if (declaration && "type" in declaration) {
    const typeNode = declaration.type;
    if (typeNode && typeof typeNode === "object" && "getText" in typeNode) {
      const text = (typeNode as NativeNode).getText();
      if (text.includes("|") || !type.getAliasSymbol()) return text;
    }
  }

  const aliasSymbol = type.getAliasSymbol();
  const aliasDeclaration = aliasSymbol
    ? resolveDeclaration(aliasSymbol, project)
    : undefined;
  if (aliasDeclaration && "type" in aliasDeclaration) {
    const typeNode = aliasDeclaration.type;
    if (typeNode && typeof typeNode === "object" && "getText" in typeNode) {
      return (typeNode as NativeNode).getText();
    }
  }

  return undefined;
};

const formatLiteralType = (
  type: NativeType,
  sync: NativeSyncModule,
): string | undefined => {
  if ((type.flags & sync.TypeFlags.Undefined) !== 0) return "undefined";
  if ((type.flags & sync.TypeFlags.Null) !== 0) return "null";
  if (type.isStringLiteralType()) return JSON.stringify(type.value);
  if (type.isNumberLiteralType()) return String(type.value);
  if (type.isBooleanLiteralType()) return String(type.value);
  return undefined;
};

const splitUnionText = (value: string): string[] =>
  value
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);

const getDocgenType = ({
  config,
  formatted,
  isRequired,
  project,
  symbol,
  sync,
  type,
  unionTypes,
}: {
  config: Options;
  formatted: string;
  isRequired: boolean;
  project: NativeProject;
  symbol: NativeSymbol;
  sync: NativeSyncModule;
  type: NativeType | undefined;
  unionTypes: readonly NativeType[];
}): DocgenPropType => {
  if (config.shouldExtractValuesFromUnion && formatted === "boolean") {
    return {
      name: "enum",
      raw: "boolean",
      value: [{ value: "false" }, { value: "true" }],
    };
  }
  const literalValues = unionTypes.map((member) =>
    formatLiteralType(member, sync),
  );
  // RDT's enum option also extracts unions made entirely of literal values.
  const shouldExtractUnion =
    (config.shouldExtractValuesFromUnion ||
      config.shouldExtractLiteralValuesFromEnum) &&
    unionTypes.length > 0 &&
    literalValues.every((value) => value !== undefined);

  if (!shouldExtractUnion) return { name: formatted };

  // A single declaration can describe just one branch of a merged prop.
  let raw = type
    ? (getTypeDeclarationText(type, symbol, project) ?? formatted)
    : formatted;
  const hasUndefined = literalValues.includes("undefined");
  if (hasUndefined && !splitUnionText(raw).includes("undefined")) {
    raw = `${raw} | undefined`;
  }

  const resolvedValues = literalValues.filter(
    (value, index, all): value is string =>
      value !== undefined && all.indexOf(value) === index,
  );
  const sourceValues = splitUnionText(raw);
  const preservesResolvedValues =
    sourceValues.length === resolvedValues.length &&
    sourceValues.every((value) => resolvedValues.includes(value));
  const values = preservesResolvedValues
    ? [
        ...sourceValues.filter((value) => value === "undefined"),
        ...sourceValues.filter((value) => value !== "undefined"),
      ]
    : resolvedValues;
  const filteredValues =
    !isRequired && config.shouldRemoveUndefinedFromOptional
      ? values.filter((value) => value !== "undefined")
      : values;

  if (config.shouldSortUnions) {
    filteredValues.sort((a, b) => a.localeCompare(b));
  }

  return {
    name: "enum",
    raw:
      !isRequired && config.shouldRemoveUndefinedFromOptional
        ? splitUnionText(raw)
            .filter((value) => value !== "undefined")
            .join(" | ")
        : raw,
    value: filteredValues.map((value) => ({ value })),
  };
};

const parseDefaultValue = (
  value: string | undefined,
  saveAsString: boolean,
): DocgenJsonValue | null => {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (saveAsString) return trimmed;
  if (/^(?:true|false)$/.test(trimmed)) return trimmed === "true";
  if (trimmed === "null") return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

const normalizeDocumentation = (value: string) =>
  value.replace(/\r\n?/g, "\n").replace(/^[\t ]+$/gm, "");

const findFunctionNode = (
  node: NativeNode | undefined,
  ast: NativeAstModule,
): NativeNode | undefined => {
  if (!node) return undefined;
  if (
    ast.isArrowFunction(node) ||
    ast.isFunctionDeclaration(node) ||
    ast.isFunctionExpression(node)
  ) {
    return node;
  }
  if (ast.isVariableDeclaration(node)) {
    return findFunctionNode(node.initializer, ast);
  }
  if (ast.isCallExpression(node)) {
    for (const argument of node.arguments) {
      const candidate = findFunctionNode(argument, ast);
      if (candidate) return candidate;
    }
  }
  return undefined;
};

const getBindingDefaults = (
  componentDeclaration: NativeNode | undefined,
  ast: NativeAstModule,
) => {
  const defaults = new Map<string, string>();
  const functionNode = findFunctionNode(componentDeclaration, ast);
  if (!functionNode || !("parameters" in functionNode)) return defaults;
  const parameter = (
    functionNode as NativeNode & {
      readonly parameters: readonly {
        readonly name: NativeNode;
      }[];
    }
  ).parameters[0];
  if (!parameter || !ast.isObjectBindingPattern(parameter.name))
    return defaults;

  for (const element of parameter.name.elements) {
    const binding = element as BindingElement;
    if (!binding.initializer) continue;
    const name = binding.propertyName?.getText() ?? binding.name?.getText();
    if (name)
      defaults.set(
        name.replace(/^['"]|['"]$/g, ""),
        binding.initializer.getText(),
      );
  }
  return defaults;
};

const getComponentAssignments = (
  sourceFile: NativeSourceFile,
  target: string,
  ast: NativeAstModule,
) => {
  let displayName: string | undefined;
  let useRuntimeDisplayName = false;
  const defaults = new Map<string, string>();
  const visit = (node: NativeNode): void => {
    // A function body can contain another binding with the same name.
    if (ast.isFunctionLikeDeclaration(node)) return;
    if (
      ast.isBinaryExpression(node) &&
      node.operatorToken.kind === ast.SyntaxKind.EqualsToken &&
      ast.isPropertyAccessExpression(node.left) &&
      node.left.expression.getText() === target
    ) {
      const propertyName = node.left.name.getText();
      let expression = node.right;
      while (
        ast.isAsExpression(expression) ||
        ast.isSatisfiesExpression(expression) ||
        ast.isParenthesizedExpression(expression) ||
        ast.isTypeAssertion(expression) ||
        ast.isNonNullExpression(expression)
      )
        expression = expression.expression;
      if (propertyName === "displayName") {
        // Nested assignments may be conditional or refer to a shadowed binding.
        // Only a direct module-level assignment establishes a static name.
        if (
          ast.isExpressionStatement(node.parent) &&
          node.parent.parent === sourceFile &&
          ast.isStringLiteralLikeNode(expression)
        ) {
          displayName = expression.text;
          useRuntimeDisplayName = false;
        } else {
          useRuntimeDisplayName = true;
        }
      } else if (
        propertyName === "defaultProps" &&
        ast.isObjectLiteralExpression(expression)
      ) {
        defaults.clear();
        for (const property of expression.properties) {
          if (!ast.isPropertyAssignment(property)) continue;
          defaults.set(
            property.name.getText().replace(/^['"]|['"]$/g, ""),
            property.initializer.getText(),
          );
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return { defaults, displayName, useRuntimeDisplayName };
};

const shouldIncludeProp = (
  config: Options,
  prop: DocgenProp,
  componentName: string,
) => {
  const filter = config.propFilter ?? defaultPropFilter;
  if (typeof filter === "function") {
    return filter(prop as never, { name: componentName });
  }
  const skippedNames = Array.isArray(filter.skipPropsWithName)
    ? filter.skipPropsWithName
    : filter.skipPropsWithName
      ? [filter.skipPropsWithName]
      : [];
  if (skippedNames.includes(prop.name)) return false;
  return !(filter.skipPropsWithoutDoc && !prop.description);
};

const addSymbolDependencies = (
  symbol: NativeSymbol | undefined,
  dependencies: Set<string>,
  trackedFiles: ReadonlySet<string>,
  normalizedDeclarationPaths: Map<string, string>,
) => {
  if (!symbol) return;
  for (const declaration of symbol.declarations) {
    const key = declaration.path;
    let declarationPath = normalizedDeclarationPaths.get(key);
    if (declarationPath === undefined) {
      declarationPath = normalizeBoundaryPath(key);
      normalizedDeclarationPaths.set(key, declarationPath);
    }
    if (trackedFiles.has(declarationPath)) dependencies.add(declarationPath);
  }
};

// A primitive or optional union can lose its alias in the checked type.
// Follow the written references as well, including any intermediate re-exports.
const collectDeclaredTypeSymbols = function* (
  declarations: ReadonlySet<NativeNode>,
  interfaces: ReadonlySet<NativeSymbol>,
  project: NativeProject,
  ast: NativeAstModule,
  sync: NativeSyncModule,
): NativeRequestGenerator<Set<NativeSymbol>> {
  const names = new Set<NativeNode>();
  const visit = (node: NativeNode): void => {
    if (ast.isTypeReferenceNode(node)) names.add(node.typeName);
    if (ast.isTypeQueryNode(node)) names.add(node.exprName);
    if (ast.isImportTypeNode(node) && node.qualifier) names.add(node.qualifier);
    node.forEachChild(visit);
  };
  for (const declaration of declarations) {
    if (
      (ast.isPropertySignatureDeclaration(declaration) ||
        ast.isPropertyDeclaration(declaration) ||
        ast.isParameterDeclaration(declaration)) &&
      declaration.type
    )
      visit(declaration.type);
  }

  // The checker already followed base interfaces. Inspect just their written
  // type arguments, which may have been reduced to primitives (Base<Size>).
  for (const symbol of interfaces) {
    for (const reference of symbol.declarations) {
      const declaration = reference.resolve(project);
      if (!declaration || !ast.isInterfaceDeclaration(declaration)) continue;
      for (const clause of declaration.heritageClauses ?? []) {
        for (const base of clause.types) {
          for (const argument of base.typeArguments ?? []) visit(argument);
        }
      }
    }
  }

  const seen = new Set<NativeSymbol>();
  const { checker } = project;
  const resolveAlias = function* (alias: NativeSymbol) {
    const resolve =
      checker.getImmediateAliasedSymbol ?? checker.getAliasedSymbol;
    const node = resolveDeclaration(alias, project);
    const owner =
      node && ast.isImportSpecifier(node)
        ? node.parent.parent.parent
        : node && ast.isExportSpecifier(node)
          ? node.parent.parent
          : undefined;
    if (
      !owner ||
      !(ast.isImportDeclaration(owner) || ast.isExportDeclaration(owner)) ||
      !owner.moduleSpecifier
    ) {
      return yield* resolve.gen(alias);
    }

    // An export * has no alias of its own. The checker jumps straight to
    // the next declaration, but redirecting an intervening module matters.
    const [target, entry] = yield* sync.all(
      resolve.gen(alias),
      checker.getSymbolAtLocation.gen(owner.moduleSpecifier),
    );
    if (!entry || !target) return target;
    const visited = new Set<NativeSymbol>();
    let modules = [entry];
    while (modules.length > 0) {
      const stars: NativeNode[] = [];
      for (const module of modules) {
        if (visited.has(module)) continue;
        visited.add(module);
        if (
          target.declarations.some(
            ({ path }) => path === module.declarations[0]?.path,
          )
        )
          continue;
        seen.add(module);
        const source = resolveDeclaration(module, project);
        if (!source || !ast.isSourceFile(source)) continue;
        for (const statement of source.statements) {
          if (
            ast.isExportDeclaration(statement) &&
            !statement.exportClause &&
            statement.moduleSpecifier
          )
            stars.push(statement.moduleSpecifier);
        }
      }
      if (!stars.length) break;
      // Follow only the branches that actually supply this symbol.
      const candidates = (yield* checker.getSymbolAtLocation.gen(stars)).filter(
        (symbol): symbol is NativeSymbol => !!symbol && !visited.has(symbol),
      );
      if (!candidates.length) break;
      const members = yield* sync.all(
        ...candidates.map((module) =>
          checker.getMemberInModuleExports.gen(module, target.name),
        ),
      );
      modules = candidates.filter((_, index) => members[index] === target);
    }
    return target;
  };
  while (names.size > 0) {
    let symbols = yield* checker.getSymbolAtLocation.gen([...names]);
    names.clear();
    while (symbols.length > 0) {
      const aliases: NativeSymbol[] = [];
      for (const symbol of symbols) {
        if (!symbol || seen.has(symbol)) continue;
        seen.add(symbol);
        if (symbol.flags & sync.SymbolFlags.Alias) {
          aliases.push(symbol);
        } else if (symbol.flags & sync.SymbolFlags.TypeAlias) {
          const declaration = resolveDeclaration(symbol, project);
          if (declaration && ast.isTypeAliasDeclaration(declaration))
            visit(declaration.type);
        }
      }
      if (!aliases.length) break;
      symbols = yield* sync.all(...aliases.map(resolveAlias));
    }
  }
  return seen;
};

// TypeScript 7.1 re-requests type-reference arguments through the checker.
// Reuse only exact compiler objects in this snapshot and project, with a
// bound for large projects. The other Type getters keep their own caches.
interface NativeTypeArgumentCache {
  entries: WeakMap<NativeType, readonly NativeType[]>;
  remaining: number;
}

const MAX_CACHED_NATIVE_TYPE_ARGUMENTS = 4096;

const getReferenceTypeArguments = function* (
  checker: NativeChecker,
  type: Parameters<NativeChecker["getTypeArguments"]>[0],
  cache: NativeTypeArgumentCache,
): NativeRequestGenerator<readonly NativeType[]> {
  const cached = cache.entries.get(type);
  if (cached !== undefined) return cached;
  const resolved = yield* checker.getTypeArguments.gen(type);
  if (cache.remaining > 0 && !cache.entries.has(type)) {
    cache.entries.set(type, resolved);
    cache.remaining -= 1;
  }
  return resolved;
};

const addTypeDependencies = function* (
  initialTypes: readonly NativeType[],
  checker: NativeChecker,
  compoundTypesById: Map<number, readonly NativeType[]>,
  dependencies: Set<string>,
  seenTypes: Set<number>,
  sync: NativeSyncModule,
  trackedFiles: ReadonlySet<string>,
  normalizedDeclarationPaths: Map<string, string>,
  typeArgumentCache: NativeTypeArgumentCache,
  interfaces: Set<NativeSymbol>,
): NativeRequestGenerator<void> {
  let pendingTypes = [...initialTypes];

  while (pendingTypes.length > 0) {
    const types: NativeType[] = [];
    for (const type of pendingTypes) {
      if (seenTypes.has(type.id)) continue;
      seenTypes.add(type.id);
      types.push(type);
    }
    if (types.length === 0) break;

    const compoundTypes = types.filter(
      (type) => type.isUnionType() || type.isIntersectionType(),
    );
    const typeReferences = types.filter((type) => type.isTypeReference());
    const classOrInterfaceTypes = types.filter((type) =>
      type.isClassOrInterface(),
    );
    const batchResults = yield* sync.all(
      ...types.map((type) => type.getSymbol.gen()),
      ...types.map((type) => type.getAliasSymbol.gen()),
      ...types.map((type) => type.getAliasTypeArguments.gen()),
      ...compoundTypes.map((type) => type.getTypes.gen()),
      ...typeReferences.map((type) =>
        getReferenceTypeArguments(checker, type, typeArgumentCache),
      ),
      ...classOrInterfaceTypes.map((type) => type.getBaseTypes.gen()),
    );
    let resultOffset = 0;
    const takeResults = (count: number) => {
      const results = batchResults.slice(resultOffset, resultOffset + count);
      resultOffset += count;
      return results;
    };
    const symbols = takeResults(types.length) as readonly (
      | NativeSymbol
      | undefined
    )[];
    const aliasSymbols = takeResults(types.length) as readonly (
      | NativeSymbol
      | undefined
    )[];
    const aliasTypeArguments = takeResults(
      types.length,
    ) as readonly (readonly NativeType[])[];
    const compoundTypeArguments = takeResults(
      compoundTypes.length,
    ) as readonly (readonly NativeType[] | undefined)[];
    const referenceTypeArguments = takeResults(
      typeReferences.length,
    ) as readonly (readonly NativeType[])[];
    const baseTypes = takeResults(classOrInterfaceTypes.length) as readonly (
      | readonly NativeType[]
      | undefined
    )[];

    for (const [index, type] of compoundTypes.entries()) {
      compoundTypesById.set(type.id, compoundTypeArguments[index] ?? []);
    }

    for (const symbol of symbols) {
      if (symbol && symbol.flags & sync.SymbolFlags.Interface)
        interfaces.add(symbol);
      addSymbolDependencies(
        symbol,
        dependencies,
        trackedFiles,
        normalizedDeclarationPaths,
      );
    }
    for (const symbol of aliasSymbols) {
      addSymbolDependencies(
        symbol,
        dependencies,
        trackedFiles,
        normalizedDeclarationPaths,
      );
    }

    pendingTypes = [
      ...aliasTypeArguments.flat(),
      ...compoundTypeArguments.flatMap((arguments_) => arguments_ ?? []),
      ...referenceTypeArguments.flat(),
      ...baseTypes.flatMap((arguments_) => arguments_ ?? []),
    ];
  }
};

interface CachedNativePropMetadata {
  readonly declaration: NativeNode;
  readonly type: NativeType;
  readonly formatted?: string;
  readonly tags?: readonly { readonly name: string; readonly text?: string }[];
  readonly documentation?: string;
}

interface NativePropMetadataCache {
  readonly entries: WeakMap<NativeSymbol, CachedNativePropMetadata>;
  readonly typeArguments: NativeTypeArgumentCache;
  writes: number;
}

const MAX_CACHED_NATIVE_PROP_WRITES = 8192;

const extractNativeComponents = function* ({
  ast,
  config,
  fileName,
  project,
  propMetadataCache,
  sourceFile,
  sync,
  trackedFiles,
}: {
  ast: NativeAstModule;
  config: Options;
  fileName: string;
  project: NativeProject;
  propMetadataCache: NativePropMetadataCache;
  sourceFile: NativeSourceFile;
  sync: NativeSyncModule;
  trackedFiles: ReadonlySet<string>;
}): NativeRequestGenerator<NativeExtractionResult> {
  const checker = project.checker;
  const compoundTypesById = new Map<number, readonly NativeType[]>();
  // The analysis input is already canonical. addSymbolDependencies resolves
  // declaration paths before inserting them into this set.
  const dependencies = new Set<string>([fileName]);
  const propDeclarations = new Set<NativeNode>();
  const interfaces = new Set<NativeSymbol>();
  const seenDependencyTypes = new Set<number>();
  const normalizedDeclarationPaths = new Map<string, string>();
  const moduleSymbol = yield* checker.getSymbolOfSourceFile.gen(fileName);
  if (!moduleSymbol) return { components: [], dependencies };
  const exports = yield* checker.getExportsOfModule.gen(moduleSymbol);
  const components: {
    component: DocgenComponent;
    declarationPosition: number;
    functionDeclaration: boolean;
  }[] = [];

  for (const exportSymbol of exports) {
    const componentSymbol = resolveExportSymbol(
      exportSymbol,
      checker,
      sync.SymbolFlags,
    );
    const declaration = resolveDeclaration(componentSymbol, project);
    if (!declaration) continue;
    const targetExpression = getLocalRuntimeTarget({
      ast,
      componentSymbol,
      exportSymbol,
      project,
      sourceFile,
    });
    if (
      !targetExpression ||
      !IDENTIFIER_PATTERN.test(targetExpression) ||
      !/^[A-Z]/.test(
        exportSymbol.name === "default" ? targetExpression : exportSymbol.name,
      )
    ) {
      continue;
    }

    const [componentType, componentTagInfo, componentDocumentation] =
      yield* sync.all(
        checker.getTypeOfSymbolAtLocation.gen(componentSymbol, declaration),
        componentSymbol.getJsDocTags.gen(checker),
        componentSymbol.getDocumentationComment.gen(checker),
      );
    const signature = (yield* componentType.getCallSignatures.gen())[0];
    if (!signature) continue;
    addSymbolDependencies(
      componentSymbol,
      dependencies,
      trackedFiles,
      normalizedDeclarationPaths,
    );

    const componentTags = tagsToRecord(componentTagInfo);
    // Legacy naming callbacks receive the resolved symbol, including aliases.
    const resolvedDisplayName = config.componentNameResolver?.(
      {
        getEscapedName: () => componentSymbol.escapedName,
        getName: () => componentSymbol.name,
        name: componentSymbol.name,
      } as never,
      sourceFile as never,
    );
    const visibleName = componentTags.visibleName;
    const assigned = getComponentAssignments(sourceFile, targetExpression, ast);
    const explicitName =
      resolvedDisplayName || (typeof visibleName === "string" && visibleName);
    const displayName =
      explicitName ||
      assigned.displayName ||
      (exportSymbol.name === "default"
        ? getDefaultComponentName(sourceFile.fileName)
        : componentSymbol.name);
    const bindingDefaults = getBindingDefaults(declaration, ast);
    const props: Record<string, DocgenProp> = {};
    const parameters = yield* signature.getParameters.gen();

    if (parameters[0]) {
      const parameter = resolveDeclaration(parameters[0], project);
      if (parameter) propDeclarations.add(parameter);
      const propsType = yield* checker.getParameterType.gen(signature, 0);
      const [propsAliasSymbol, propsSymbol] = yield* sync.all(
        propsType.getAliasSymbol.gen(),
        propsType.getSymbol.gen(),
      );
      const propsParentName =
        propsAliasSymbol?.name ?? propsSymbol?.name ?? parameters[0].name;
      const propEntries = yield* getPropEntries(propsType, project, sync);
      const variantIndices = new Map<string, number[]>();
      // The builtin filter only needs the declaring file. Avoid requesting
      // discarded props' documentation and type display text, but retain their
      // semantic types and declaration dependencies for edit invalidation.
      // Custom filters still see the same complete metadata as before.
      const documentedProps = propEntries.flatMap((entry, index) => {
        // Use the path as a cheap precheck, not as the filtering decision.
        // Resolve the actual parent exactly as the normal filter does, since
        // symlinks and declarations may have different reported paths.
        const parents =
          config.propFilter === undefined &&
          entry.symbol.declarations[0]?.path.includes("node_modules")
            ? getDeclarationParents(
                entry.symbol.declarations,
                project,
                propsParentName,
              )
            : undefined;
        if (parents?.[0]?.fileName.includes("node_modules")) return [];
        if (entry.variantOnly) {
          const indices = variantIndices.get(entry.symbol.name) ?? [];
          indices.push(index);
          variantIndices.set(entry.symbol.name, indices);
        }
        return [{ ...entry, index, parents }];
      });
      // Reuse only compiler-identical symbols and declaration objects from
      // this project snapshot. Do not cache component-specific defaults,
      // dependency attribution, or outputs of user-supplied filters.
      const cached = propEntries.map(({ symbol, declaration }) => {
        const entry = propMetadataCache.entries.get(symbol);
        return entry?.declaration === declaration ? entry : undefined;
      });
      const missingTypes = propEntries.filter((_, index) => !cached[index]);
      const missingDocs = documentedProps.filter(
        ({ index }) => cached[index]?.formatted === undefined,
      );
      const fresh =
        missingTypes.length + missingDocs.length > 0
          ? yield* sync.all(
              ...missingTypes.map(({ declaration, symbol }) =>
                checker.getTypeOfSymbolAtLocation.gen(symbol, declaration),
              ),
              ...missingDocs.map(({ symbol }) =>
                symbol.getJsDocTags.gen(checker),
              ),
              ...missingDocs.map(({ symbol }) =>
                symbol.getDocumentationComment.gen(checker),
              ),
            )
          : [];
      // The first batch results are the uncached types in declaration order.
      let nextType = 0;
      const metadata: CachedNativePropMetadata[] = propEntries.map(
        ({ declaration }, index) =>
          cached[index] ?? {
            declaration,
            type: fresh[nextType++] as NativeType,
          },
      );
      const propTypes = metadata.map((entry) => entry.type);
      const formatted =
        missingDocs.length > 0
          ? yield* sync.all(
              ...missingDocs.map(({ declaration, index }) =>
                checker.typeToString.gen(propTypes[index], declaration),
              ),
            )
          : [];
      for (const [i, { index }] of missingDocs.entries()) {
        metadata[index] = {
          ...metadata[index],
          formatted: formatted[i],
          tags: fresh[
            missingTypes.length + i
          ] as CachedNativePropMetadata["tags"],
          documentation: fresh[
            missingTypes.length + missingDocs.length + i
          ] as string,
        };
      }
      for (const [i, { symbol }] of propEntries.entries()) {
        const entry = metadata[i];
        if (
          entry !== cached[i] &&
          propMetadataCache.writes < MAX_CACHED_NATIVE_PROP_WRITES
        ) {
          propMetadataCache.entries.set(symbol, entry);
          propMetadataCache.writes += 1;
        }
      }
      yield* addTypeDependencies(
        [propsType, ...propTypes],
        checker,
        compoundTypesById,
        dependencies,
        seenDependencyTypes,
        sync,
        trackedFiles,
        normalizedDeclarationPaths,
        propMetadataCache.typeArguments,
        interfaces,
      );

      for (const { symbol } of propEntries) {
        addSymbolDependencies(
          symbol,
          dependencies,
          trackedFiles,
          normalizedDeclarationPaths,
        );
      }
      const formattedTypeAt = (index: number) => {
        const formatted = metadata[index].formatted;
        if (formatted === undefined) {
          throw new Error(
            `Missing native type for prop "${propEntries[index].symbol.name}"`,
          );
        }
        return formatted;
      };
      for (const {
        declaration: propDeclaration,
        index: typeIndex,
        parents: preparedParents,
        symbol: propSymbol,
      } of documentedProps) {
        if (propSymbol.declarations.length > 1) {
          // A shared union key can refer to a different alias in each branch.
          for (const reference of propSymbol.declarations) {
            const node = reference.resolve(project);
            if (node) propDeclarations.add(node);
          }
        } else {
          propDeclarations.add(propDeclaration);
        }
        const variants = variantIndices.get(propSymbol.name);
        if (variants && variants[0] !== typeIndex) continue;
        const propMetadata = metadata[typeIndex];
        const propType = propMetadata.type;
        let declarations = propSymbol.declarations;
        let formattedType = formattedTypeAt(typeIndex);
        let unionTypes = propType.isUnionType()
          ? (compoundTypesById.get(propType.id) ?? [])
          : [];
        if (variants && variants.length > 1) {
          // The same key may appear in several, but not all, variants.
          // Combine it once before applying the user's prop filter.
          declarations = variants.flatMap(
            (index) => propEntries[index].symbol.declarations,
          );
          const names = new Set(variants.map(formattedTypeAt));
          if (names.size > 1) {
            formattedType = [...names].join(" | ");
            unionTypes = variants.flatMap((index) => {
              const type = propTypes[index];
              return type.isUnionType()
                ? (compoundTypesById.get(type.id) ?? [])
                : [type];
            });
          }
        }
        const parents =
          preparedParents ??
          getDeclarationParents(declarations, project, propsParentName);
        const tags = tagsToRecord(propMetadata.tags ?? []);
        const isRequired =
          !variants && (propSymbol.flags & sync.SymbolFlags.Optional) === 0;
        const runtimeDefaultSource =
          assigned.defaults.get(propSymbol.name) ??
          bindingDefaults.get(propSymbol.name);
        const defaultSource =
          runtimeDefaultSource ??
          (typeof tags.default === "string" ? tags.default : undefined);
        const defaultValue = parseDefaultValue(
          defaultSource,
          config.savePropValueAsString ?? false,
        );
        const prop: DocgenProp = {
          ...(parents.length > 0 ? { declarations: parents } : {}),
          defaultValue:
            defaultSource === undefined ? null : { value: defaultValue },
          description: normalizeDocumentation(propMetadata.documentation ?? ""),
          name: propSymbol.name,
          ...(parents[0] ? { parent: parents[0] } : {}),
          required: isRequired && runtimeDefaultSource === undefined,
          ...(config.shouldIncludePropTagMap === false ? {} : { tags }),
          type: getDocgenType({
            config,
            formatted: formattedType,
            isRequired,
            project,
            symbol: propSymbol,
            sync,
            type: declarations.length === 1 ? propType : undefined,
            unionTypes,
          }),
        };

        if (
          !(
            config.skipChildrenPropWithoutDoc &&
            prop.name === "children" &&
            !prop.description
          ) &&
          shouldIncludeProp(config, prop, componentSymbol.name)
        ) {
          props[prop.name] = prop;
        }
      }
    }

    components.push({
      component: {
        description: normalizeDocumentation(componentDocumentation),
        displayName,
        ...(!explicitName && assigned.useRuntimeDisplayName
          ? { useRuntimeDisplayName: true }
          : {}),
        filePath: toTypeScriptPath(sourceFile.fileName),
        methods: [],
        props,
        tags: componentTags,
        targetExpression,
      },
      declarationPosition: declaration.pos,
      functionDeclaration: ast.isFunctionDeclaration(declaration),
    });
  }

  const declaredSymbols = yield* collectDeclaredTypeSymbols(
    propDeclarations,
    interfaces,
    project,
    ast,
    sync,
  );
  for (const symbol of declaredSymbols) {
    addSymbolDependencies(
      symbol,
      dependencies,
      trackedFiles,
      normalizedDeclarationPaths,
    );
  }
  components.sort(
    (left, right) =>
      Number(right.functionDeclaration) - Number(left.functionDeclaration) ||
      left.declarationPosition - right.declarationPosition,
  );

  return {
    components: components.map(({ component }) => component),
    dependencies,
  };
};

const describeNativeBackend = (rootDir: string): BackendDescriptor =>
  Object.freeze({
    cacheFingerprint: createDependencyVersionFingerprint({
      packageNames: ["typescript"],
      rootDir,
      schema: "native-backend-1",
    }),
    id: "typescript/native",
  });

const createNativeBackend = async (
  config: Options,
  rootDir: string,
  selection: BackendFileSelection,
  loaders: NativeBackendLoaders,
): Promise<DocgenBackend> => {
  const { ast, sync } = await loadNativeModules(loaders);
  const usesExplicitSnapshots =
    typeof Object.getOwnPropertyDescriptor(sync.API.prototype, "createSnapshot")
      ?.get === "function";
  let api: NativeApi | undefined;
  let requestProfiler:
    | ReturnType<typeof createNativeRequestProfiler>
    | undefined;
  let snapshot: NativeSnapshot | undefined;
  let standaloneProgram: NativeProgram | undefined;
  let projects: readonly NativeProject[] = [];
  let rootFiles: readonly string[] = [];
  let openProjectPaths: readonly string[] = [];
  let configPath: string | undefined;
  let generation = 0;
  let latestRevision = 0;
  let disposed = false;
  const configFiles = new Set<string>();
  const docgenFiles = new Set<string>();
  const trackedFiles = new Set<string>();
  const sourceFileClassifications = new Map<
    string,
    "defaultLibrary" | "externalLibrary" | "project"
  >();
  const projectByFile = new Map<string, NativeProject>();
  const sourceAliases = new Map<string, Set<string>>();
  const deletedAliases = new Map<string, Set<string>>();
  let cachedProjectState: BackendProjectState = {
    configFiles: [],
    docgenFiles: [],
    generation,
    trackedFiles: [],
  };

  const refreshCachedProjectState = () => {
    cachedProjectState = {
      configFiles: [...configFiles].sort(),
      docgenFiles: [...docgenFiles].sort(),
      generation,
      trackedFiles: [...trackedFiles].sort(),
    };
  };

  const getProjectState = (): BackendProjectState => cachedProjectState;

  let propMetadataByProject = new WeakMap<
    NativeProject,
    NativePropMetadataCache
  >();

  const disposeProgramState = () => {
    standaloneProgram?.dispose();
    standaloneProgram = undefined;
    if (
      !usesExplicitSnapshots &&
      snapshot &&
      api &&
      openProjectPaths.length > 0
    ) {
      const previousSnapshot = snapshot;
      const closingSnapshot = (
        api as unknown as LegacyNativeApi
      ).updateSnapshot({
        closeProjects: openProjectPaths,
      });
      previousSnapshot.dispose();
      closingSnapshot.dispose();
    } else {
      snapshot?.dispose();
    }
    snapshot = undefined;
    openProjectPaths = [];
    projects = [];
    propMetadataByProject = new WeakMap();
    projectByFile.clear();
    sourceAliases.clear();
    deletedAliases.clear();
    sourceFileClassifications.clear();
  };

  const synchronizeProjectStateCore = () => {
    if (!api) throw new Error("No TypeScript native API is available");
    configFiles.clear();
    docgenFiles.clear();
    trackedFiles.clear();
    projectByFile.clear();
    sourceAliases.clear();
    if (configPath) configFiles.add(configPath);
    const seenSourceFiles = new Set<string>();

    for (const project of projects) {
      const [projectConfigs, projectFiles] = api.batch(
        project.program.getConfigFileNames.gen(),
        project.program.getSourceFileNames.gen(),
      );
      for (const projectConfig of projectConfigs) {
        configFiles.add(normalizeBoundaryPath(projectConfig));
      }
      const unclassifiedFiles: {
        normalizedFile: string;
        projectFile: string;
      }[] = [];
      for (const projectFile of projectFiles) {
        const normalizedFile = normalizeBoundaryPath(projectFile);
        // Vite watches physical files, but TypeScript keys its snapshot by
        // the import paths, including each symlink to the same declaration.
        if (
          projectFile !== normalizedFile &&
          projectFile !== toTypeScriptPath(normalizedFile)
        ) {
          const aliases =
            sourceAliases.get(normalizedFile) ?? new Set<string>();
          aliases.add(projectFile);
          sourceAliases.set(normalizedFile, aliases);
        }
        seenSourceFiles.add(normalizedFile);
        if (!projectByFile.has(normalizedFile)) {
          projectByFile.set(normalizedFile, project);
        }
        const existingClassification =
          sourceFileClassifications.get(normalizedFile);
        if (existingClassification !== undefined) {
          if (existingClassification !== "defaultLibrary")
            trackedFiles.add(normalizedFile);
          continue;
        }
        unclassifiedFiles.push({ normalizedFile, projectFile });
      }

      const metadata =
        unclassifiedFiles.length > 0
          ? api.batch(
              ...unclassifiedFiles.map(({ projectFile }) =>
                project.program.getSourceFileMetadata.gen(projectFile),
              ),
            )
          : [];
      for (const [index, { normalizedFile }] of unclassifiedFiles.entries()) {
        const classification = metadata[index]?.isDefaultLibrary
          ? "defaultLibrary"
          : metadata[index]?.isFromExternalLibrary ||
              NODE_MODULES_SEGMENT_PATTERN.test(normalizedFile)
            ? "externalLibrary"
            : "project";
        sourceFileClassifications.set(normalizedFile, classification);
        if (classification !== "defaultLibrary")
          trackedFiles.add(normalizedFile);
      }
    }

    for (const fileName of sourceFileClassifications.keys()) {
      if (!seenSourceFiles.has(fileName)) {
        sourceFileClassifications.delete(fileName);
      }
    }

    for (const fileName of trackedFiles) {
      // Imported declarations participate in invalidation without becoming
      // component extraction targets themselves.
      if (
        sourceFileClassifications.get(fileName) === "project" &&
        selection.matchesDocgenFile(fileName)
      )
        docgenFiles.add(fileName);
    }
    refreshCachedProjectState();
  };

  const synchronizeProjectState = () => {
    const shouldMeasure = config.__benchmark?.onPhase !== undefined;
    if (!shouldMeasure) {
      synchronizeProjectStateCore();
      return;
    }
    const startedAt = performance.now();
    try {
      synchronizeProjectStateCore();
      try {
        config.__benchmark?.onPhase?.({
          durationMs: performance.now() - startedAt,
          fileCount: trackedFiles.size,
          phase: "native-project-sync",
          revision: latestRevision,
          status: "completed",
        });
      } catch {
        // Benchmark instrumentation is observational.
      }
    } catch (error) {
      try {
        config.__benchmark?.onPhase?.({
          durationMs: performance.now() - startedAt,
          fileCount: trackedFiles.size,
          phase: "native-project-sync",
          revision: latestRevision,
          status: "failed",
        });
      } catch {
        // Benchmark instrumentation is observational.
      }
      throw error;
    }
  };

  const initializeProgramState = async () => {
    if (disposed) throw new Error("Native docgen backend has been disposed");
    if (projects.length > 0) return;
    api ??= new sync.API({
      collectTiming: config.__benchmark?.collectNativeTiming ?? false,
      cwd: rootDir,
    });
    if (config.__benchmark?.collectNativeRequestProfile && !requestProfiler) {
      requestProfiler = createNativeRequestProfiler(api);
      config.__benchmark.getNativeRequestProfile = () =>
        requestProfiler?.snapshot();
      config.__benchmark.resetNativeRequestProfile = () =>
        requestProfiler?.reset();
    }
    if (config.__benchmark?.collectNativeTiming) {
      config.__benchmark.getNativeTimingInfo = () => api?.getTimingInfo();
      config.__benchmark.resetNativeTimingInfo = () => api?.resetTimingInfo();
    }
    const requestedConfig = config.tsconfigPath ?? "tsconfig.json";
    const candidateConfig = resolveTsconfigPath(rootDir, requestedConfig);
    configPath =
      !config.compilerOptions &&
      (config.tsconfigPath !== undefined || existsSync(candidateConfig))
        ? candidateConfig
        : undefined;

    if (configPath) {
      rootFiles = [];
      openProjectPaths = discoverReferencedConfigs(api, configPath);
      snapshot = usesExplicitSnapshots
        ? api.createSnapshot({
            openProjects: openProjectPaths,
            ensurePrograms: true,
          })
        : (api as unknown as LegacyNativeApi).updateSnapshot({
            openProjects: openProjectPaths,
          });
      projects = snapshot.getProjects();
    } else {
      rootFiles = await discoverDocgenFiles(rootDir, selection);
      const compilerOptions = {
        jsx: sync.JsxEmit.React,
        module: sync.ModuleKind.CommonJS,
        target: ast.ScriptTarget.Latest,
        ...(config.compilerOptions as unknown as Record<string, unknown>),
      };
      if (usesExplicitSnapshots) {
        snapshot = api.createSnapshot({
          createPrograms: [{ rootFiles, compilerOptions }],
        });
        projects = snapshot.getProjects();
      } else {
        standaloneProgram = (api as unknown as LegacyNativeApi).createProgram(
          rootFiles,
          { compilerOptions },
        );
        projects = [standaloneProgram.getProject()];
      }
    }
    generation += 1;
    synchronizeProjectState();
  };

  const findProject = (
    fileName: string,
    candidates: readonly NativeProject[] = projects,
  ) =>
    (candidates === projects ? projectByFile.get(fileName) : undefined) ??
    candidates.find((project) => project.program.getSourceFile(fileName)) ??
    candidates[0];

  const getNonLibraryProjectFiles = function* (
    project: NativeProject,
  ): NativeRequestGenerator<Set<string>> {
    const files = yield* project.program.getSourceFileNames.gen();
    const metadata = yield* sync.all(
      ...files.map((file) => project.program.getSourceFileMetadata.gen(file)),
    );
    return new Set(
      files
        .filter((_, index) => !metadata[index]?.isDefaultLibrary)
        .map(normalizeBoundaryPath),
    );
  };

  const analyzeWithProject = function* (
    project: NativeProject,
    fileName: string,
    knownSourceFile?: NativeSourceFile,
    analysisTrackedFiles: ReadonlySet<string> = trackedFiles,
  ): NativeRequestGenerator<NativeExtractionResult> {
    const sourceFile =
      knownSourceFile ?? (yield* project.program.getSourceFile.gen(fileName));
    if (!sourceFile) {
      throw new Error(
        `Source file "${fileName}" was not found in the TypeScript native project`,
      );
    }
    let propMetadataCache = propMetadataByProject.get(project);
    if (!propMetadataCache) {
      propMetadataCache = {
        entries: new WeakMap(),
        typeArguments: {
          entries: new WeakMap(),
          remaining: MAX_CACHED_NATIVE_TYPE_ARGUMENTS,
        },
        writes: 0,
      };
      propMetadataByProject.set(project, propMetadataCache);
    }
    return yield* extractNativeComponents({
      ast,
      config,
      fileName,
      project,
      propMetadataCache,
      sourceFile,
      sync,
      trackedFiles: analysisTrackedFiles,
    });
  };

  const createAnalysisGenerator = function* ({
    fileName,
    revision,
    source,
  }: AnalyzeInput): NativeRequestGenerator<AnalyzeResult> {
    const normalizedFile = normalizeBoundaryPath(fileName);
    try {
      const project = findProject(normalizedFile);
      if (!project)
        throw new Error("No TypeScript native project is available");
      let result: NativeExtractionResult | undefined;
      const sourceFile =
        yield* project.program.getSourceFile.gen(normalizedFile);

      if (snapshot && api && sourceFile?.text !== source) {
        yield* api.runWithTemporaryFileUpdate.gen(
          snapshot,
          normalizedFile,
          source,
          function* analyzeTemporarySnapshot(
            temporarySnapshot: NativeSnapshot,
          ) {
            const temporaryProjects = temporarySnapshot.getProjects();
            const temporaryProject =
              temporaryProjects.find(({ id }) => id === project.id) ??
              temporaryProjects[0];
            if (!temporaryProject) {
              throw new Error(
                "No temporary TypeScript native project is available",
              );
            }
            result = yield* analyzeWithProject(
              temporaryProject,
              normalizedFile,
              undefined,
              yield* getNonLibraryProjectFiles(temporaryProject),
            );
          } as never,
        );
      } else if (standaloneProgram && sourceFile?.text !== source) {
        // TS7's temporary-snapshot API accepts configured snapshots only.
        // Keep standalone overrides isolated from the persistent program and
        // other generators in the same analysis batch.
        const sourceApiOptions = {
          cwd: rootDir,
          fs: {
            readFile: (file: string) =>
              normalizeBoundaryPath(file) === normalizedFile
                ? source
                : undefined,
          },
        };
        const LegacyApi = sync.API as unknown as LegacyNativeApiConstructor;
        const sourceApi = new LegacyApi(sourceApiOptions);
        try {
          const sourceProgram = sourceApi.createProgram(rootFiles, {
            compilerOptions: standaloneProgram.getCompilerOptions(),
          });
          try {
            const sourceProject = sourceProgram.getProject();
            [result] = sourceApi.batch(
              (function* () {
                return yield* analyzeWithProject(
                  sourceProject,
                  normalizedFile,
                  undefined,
                  yield* getNonLibraryProjectFiles(sourceProject),
                );
              })(),
            );
          } finally {
            sourceProgram.dispose();
          }
        } finally {
          sourceApi.close();
        }
      } else {
        result = yield* analyzeWithProject(project, normalizedFile, sourceFile);
      }

      if (!result)
        throw new Error("TypeScript native analysis did not complete");
      return {
        components: result.components,
        dependencies: [...result.dependencies].sort(),
        project: getProjectState(),
        revision,
        status: "ok",
        unresolvedDependencies: [],
      };
    } catch (error) {
      return {
        dependencies: trackedFiles.has(normalizedFile) ? [normalizedFile] : [],
        error: toBackendErrorRecord(error),
        project: getProjectState(),
        revision,
        status: "error",
        unresolvedDependencies: [],
      };
    }
  };

  const analyzeMany = async (
    inputs: readonly AnalyzeInput[],
  ): Promise<readonly AnalyzeResult[]> => {
    if (inputs.length === 0) return [];
    latestRevision = Math.max(
      latestRevision,
      ...inputs.map(({ revision }) => revision),
    );
    try {
      await initializeProgramState();
      const client = api;
      if (!client) throw new Error("No TypeScript native API is available");
      if (inputs.length < MIN_PROJECT_WARMUP_FILES)
        return client.batch(...inputs.map(createAnalysisGenerator));

      // Generators in the same batch can all miss the cache before the first
      // one writes to it. Finish one real input per cold project first. Keep
      // the original scheduling when user callbacks can observe the order.
      const canWarm =
        !config.componentNameResolver &&
        typeof config.propFilter !== "function";
      const coldProjects = new Set<NativeProject>();
      const first: number[] = [];
      const remaining: number[] = [];
      for (const [index, input] of inputs.entries()) {
        const project = canWarm && projectByFile.get(input.fileName);
        if (
          project &&
          !propMetadataByProject.has(project) &&
          !coldProjects.has(project)
        ) {
          coldProjects.add(project);
          first.push(index);
        } else {
          remaining.push(index);
        }
      }

      const results = new Array<AnalyzeResult>(inputs.length);
      const runBatches = (indices: number[], size: number) => {
        for (let offset = 0; offset < indices.length; offset += size) {
          const group = indices.slice(offset, offset + size);
          const batch = client.batch(
            ...group.map((index) => createAnalysisGenerator(inputs[index])),
          );
          for (const [position, index] of group.entries()) {
            results[index] = batch[position];
          }
        }
      };
      runBatches(first, MAX_NATIVE_ANALYSIS_BATCH_SIZE);
      // Bound in-flight metadata for large inherited interfaces. For simple
      // components, larger groups avoid extra round trips to the compiler.
      const wide = [...coldProjects].some(
        (project) =>
          (propMetadataByProject.get(project)?.writes ?? 0) >=
          WIDE_PROPS_THRESHOLD,
      );
      runBatches(
        remaining,
        !first.length
          ? MAX_NATIVE_ANALYSIS_BATCH_SIZE
          : wide
            ? WIDE_PROPS_BATCH_SIZE
            : NATIVE_BATCH_SIZE,
      );
      return results;
    } catch (error) {
      const backendError = toBackendErrorRecord(error);
      return inputs.map(({ fileName, revision }) => {
        const normalizedFile = normalizeBoundaryPath(fileName);
        return {
          dependencies: trackedFiles.has(normalizedFile)
            ? [normalizedFile]
            : [],
          error: backendError,
          project: getProjectState(),
          revision,
          status: "error" as const,
          unresolvedDependencies: [],
        };
      });
    }
  };

  const analyze = async (input: AnalyzeInput): Promise<AnalyzeResult> =>
    (await analyzeMany([input]))[0] as AnalyzeResult;

  const reset = async ({
    revision,
  }: Parameters<DocgenBackend["reset"]>[0]): Promise<ResetCompletion> => {
    if (revision < latestRevision) {
      return { revision, status: "superseded", supersededBy: latestRevision };
    }
    latestRevision = revision;
    disposeProgramState();
    configFiles.clear();
    docgenFiles.clear();
    trackedFiles.clear();
    refreshCachedProjectState();
    return disposed
      ? { revision, status: "disposed" }
      : { revision, status: "reset" };
  };

  const update = async ({
    change,
  }: Parameters<DocgenBackend["update"]>[0]): Promise<FileUpdateResult> => {
    if (change.revision < latestRevision || disposed) {
      return { revision: change.revision, status: "ignored" };
    }
    latestRevision = change.revision;
    const changedFile = normalizeBoundaryPath(change.fileName);
    if (configFiles.has(changedFile)) {
      await reset({ revision: change.revision });
      return { revision: change.revision, status: "project-reset" };
    }
    if (!TYPESCRIPT_FILE_PATTERN.test(changedFile)) {
      return { revision: change.revision, status: "ignored" };
    }
    await initializeProgramState();
    if (!api) return { revision: change.revision, status: "ignored" };
    const aliases =
      sourceAliases.get(changedFile) ?? deletedAliases.get(changedFile);
    const fileChanges = {
      [change.kind === "change" ? "changed" : `${change.kind}d`]: [
        changedFile,
        ...(aliases ?? []),
      ],
    } as NativeFileChanges;

    if (snapshot) {
      const previousSnapshot = snapshot;
      if (usesExplicitSnapshots) {
        const standaloneProject = !configPath ? projects[0] : undefined;
        const nextRootFiles = standaloneProject
          ? await discoverDocgenFiles(rootDir, selection)
          : rootFiles;
        snapshot = previousSnapshot.update({
          fileNotifications: fileChanges,
          ensurePrograms: true,
          reconfigurePrograms: standaloneProject
            ? [
                {
                  id: standaloneProject.id as SyntheticProjectId,
                  rootFiles: nextRootFiles,
                  compilerOptions:
                    standaloneProject.program.getCompilerOptions(),
                },
              ]
            : undefined,
        });
        rootFiles = nextRootFiles;
      } else {
        snapshot = (api as unknown as LegacyNativeApi).updateSnapshot({
          fileChanges,
        });
      }
      projects = snapshot.getProjects();
      previousSnapshot.dispose();
    } else if (standaloneProgram) {
      const nextRootFiles = await discoverDocgenFiles(rootDir, selection);
      const previousProgram = standaloneProgram;
      standaloneProgram = (api as unknown as LegacyNativeApi).createProgram(
        nextRootFiles,
        {
          compilerOptions: previousProgram.getCompilerOptions(),
        },
        previousProgram,
        fileChanges,
      );
      rootFiles = nextRootFiles;
      projects = [standaloneProgram.getProject()];
      previousProgram.dispose();
    }
    propMetadataByProject = new WeakMap();
    synchronizeProjectState();
    // A deleted import drops out of the new snapshot, but TypeScript still
    // needs its logical paths when the file is recreated.
    if (change.kind === "delete" && aliases)
      deletedAliases.set(changedFile, aliases);
    else deletedAliases.delete(changedFile);

    return trackedFiles.has(changedFile) || change.kind === "delete"
      ? {
          project: getProjectState(),
          revision: change.revision,
          status: "ready",
        }
      : { revision: change.revision, status: "ignored" };
  };

  return {
    analyze,
    analyzeMany,
    async dispose() {
      if (disposed) return;
      disposed = true;
      disposeProgramState();
      api?.close();
      api = undefined;
      requestProfiler = undefined;
      if (config.__benchmark) {
        config.__benchmark.getNativeRequestProfile = undefined;
        config.__benchmark.getNativeTimingInfo = undefined;
        config.__benchmark.resetNativeRequestProfile = undefined;
        config.__benchmark.resetNativeTimingInfo = undefined;
      }
    },
    async initialize() {
      await initializeProgramState();
      return getProjectState();
    },
    recordCacheHit() {},
    reset,
    update,
  };
};

export function createNativeBackendFactory(
  config: Options = {},
  loaders: NativeBackendLoaders = defaultLoaders,
): DocgenBackendFactory {
  if (config.docgenMode !== "native") {
    throw new Error('Native backend requires docgenMode: "native"');
  }

  return {
    async create({ rootDir, selection }) {
      return createNativeBackend(
        config,
        normalizeBoundaryPath(rootDir),
        selection,
        loaders,
      );
    },
    describe({ rootDir }) {
      return describeNativeBackend(rootDir);
    },
  };
}
