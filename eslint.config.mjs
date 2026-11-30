import { dirname, isAbsolute, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import { defineConfig } from "eslint/config";

const processLoaders = ["process", "node:process"];
const restrictedModules = ["child_process", "node:child_process", ...processLoaders, "vm", "node:vm"];
const privateSdk = {
  regex: "^openclaw(?:/|$)(?!plugin-sdk/(?:gateway-runtime|plugin-entry)$)",
  message: "Use the reviewed public Gateway/plugin-entry SDK entry points.",
};
const moduleLoaders = ["module", "node:module"].map((name) => ({
  name, importNames: ["createRequire", "default", "*"], message: "Use static ESM imports for dependency checks.",
}));
const restrictImports = (paths) => ["error", { paths: [...paths, ...moduleLoaders], patterns: [privateSdk] }];
const syntaxRestrictions = [
  {
    selector: "ImportExpression",
    message: "Use static imports so API and dependency boundaries remain reviewable.",
  },
  {
    selector: "CallExpression[callee.name='require'], MemberExpression[property.name='require'], MemberExpression[property.value='require'][computed=true], MemberExpression[property.name='getBuiltinModule'], MemberExpression[property.value='getBuiltinModule'][computed=true]",
    message: "Use static ESM imports; require aliases bypass import restrictions.",
  },
  {
    selector: "Property[key.name='getBuiltinModule'], Property[key.value='getBuiltinModule'][computed=true]",
    message: "Do not extract process loaders; use static ESM imports so dependency boundaries remain reviewable.",
  },
  {
    selector: "Property[key.name='shell'], Property[key.value='shell'], AssignmentExpression[left.property.name='shell'], AssignmentExpression[left.property.value='shell'][left.computed=true]",
    message: "Use a fixed executable and argument array without a shell option.",
  },
];

const canonicalPath = (file) => {
  try { return realpathSync(file); } catch { return resolve(file); }
};
const sourcePath = (file) => canonicalPath(resolve(import.meta.dirname, "src", file));
const sessionModules = new Map([
  ["gateway-transport", { path: sourcePath("gateway-transport.ts"), owners: [sourcePath("index.ts")] }],
  ["gateway-client", { path: sourcePath("gateway-client.ts"), owners: [sourcePath("gateway-transport.ts")] }],
  ["designer-session", { path: sourcePath("designer-session.ts"), owners: [sourcePath("gateway-client.ts")] }],
  ["slack-session", { path: sourcePath("slack-session.ts"), owners: [sourcePath("designer-session.ts")] }],
]);
const resolveSource = (source, importer) => {
  if (!source.startsWith(".") && !isAbsolute(source) && !source.startsWith("file:")) return undefined;
  const target = source.startsWith("file:") ? fileURLToPath(source) : resolve(dirname(importer), source);
  // NodeNext source uses .js specifiers for .ts files; resolve both actual JS and TS source.
  const candidates = [target, target.replace(/\.js$/, ".ts").replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts")];
  for (const candidate of candidates) {
    try { return realpathSync(candidate); } catch { /* Try the matching source extension. */ }
  }
  return canonicalPath(target);
};
const gatewayRuntimePath = canonicalPath(fileURLToPath(import.meta.resolve("openclaw/plugin-sdk/gateway-runtime")));
const sessionBoundary = {
  meta: { type: "problem", schema: [], messages: {
    boundary: "Use createRuntimeGatewayClient's supported operations; import the canonical {{module}} only from its owner.",
    key: "Only the Designer session adapter may build Slack session keys; import only parseSlackSessionRoute here.",
  } },
  create(context) {
    const importer = canonicalPath(context.filename);
    const checkImport = (node) => {
      const source = node.source.value;
      const target = resolveSource(source, context.filename);
      if (source === "openclaw/plugin-sdk/gateway-runtime" || target === gatewayRuntimePath) {
        if (importer !== sourcePath("gateway-transport.ts") || node.type !== "ImportDeclaration") {
          context.report({ node, messageId: "boundary", data: { module: source } });
        }
        return;
      }
      const basename = source.split("/").at(-1)?.replace(/\.[cm]?[jt]s$/, "");
      const entry = sessionModules.get(basename) ?? [...sessionModules.values()].find((item) => item.path === target);
      if (!entry) return;
      if (entry.path !== target || node.type !== "ImportDeclaration") {
        context.report({ node, messageId: "boundary", data: { module: basename } });
        return;
      }
      if (target === sourcePath("slack-session.ts")) {
        if (!entry.owners.includes(importer) && node.specifiers.some((specifier) =>
          specifier.type !== "ImportSpecifier" || specifier.imported.name !== "parseSlackSessionRoute")) {
          context.report({ node, messageId: "key" });
        }
      } else if (!entry.owners.includes(importer)) {
        context.report({ node, messageId: "boundary", data: { module: basename } });
      }
    };
    return {
      ImportDeclaration: checkImport,
      ExportNamedDeclaration(node) { if (node.source) checkImport(node); },
      ExportAllDeclaration: checkImport,
    };
  },
};

export default defineConfig([
  { ignores: ["dist/**", "node_modules/**", ".local/**"] },
  {
    files: ["**/*.{js,cjs,mjs,ts,cts,mts}"],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
    rules: {
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-restricted-imports": restrictImports(restrictedModules),
      "no-restricted-syntax": ["error", ...syntaxRestrictions],
    },
  },
  // These reviewed CLI and workflow helpers need fixed argument arrays, never exec/shell APIs.
  ...[
    ["scripts/check-lint.mjs", "spawnSync"],
    ["scripts/check-config.mjs", "spawnSync"],
    ["scripts/check-setup-draft.mjs", "spawnSync"],
    ["scripts/check-gateway.mjs", "spawnSync"],
    ["scripts/session-roundtrip.mjs", "spawnSync"],
    ["scripts/check-dispatcher.mjs", "execFile"],
    ["scripts/check-repository-connection.mjs", "spawnSync"],
    ["scripts/check-coding-workflow.mjs", "spawnSync"],
    ["scripts/publication-call.mjs", "spawnSync"],
  ].map(([file, allowed]) => ({
    files: [file],
    rules: {
      "no-restricted-imports": restrictImports([
        ...processLoaders, "vm", "node:vm",
        ...["child_process", "node:child_process"].map((name) => ({
          name, allowImportNames: [allowed], message: `Only ${allowed} is approved for this fixture.`,
        })),
      ]),
    },
  })),
  {
    files: ["src/**/*.{js,cjs,mjs,ts,cts,mts}"],
    plugins: { architecture: { rules: { "session-boundary": sessionBoundary } } },
    rules: { "architecture/session-boundary": "error" },
  },
  {
    files: ["ui/**/*.js"],
    languageOptions: { globals: globals.browser },
  },
  {
    // Boundary fixtures run compiled dispatcher or pinned native callbacks in a VM.
    files: ["scripts/check-dispatcher-boundaries.mjs", "scripts/check-coding-boundaries.mjs", "scripts/check-designer-intake.mjs", "scripts/check-native-timeout.mjs"],
    rules: {
      "no-restricted-imports": restrictImports([
        ...processLoaders, "child_process", "node:child_process",
        ...["vm", "node:vm"].map((name) => ({
          name, allowImportNames: ["createContext", "runInContext"],
          message: "Only the reviewed boundary VM harness operations are approved.",
        })),
      ]),
    },
  },
  {
    files: ["src/**/*.{js,cjs,mjs,ts,cts,mts}", "infra/local-dev/openclaw/workflows/**/*.mjs"],
    rules: {
      "no-restricted-imports": ["error", {
        paths: [...restrictedModules, ...moduleLoaders],
        patterns: [privateSdk, {
          regex: "(^|/)(docs|test|tests|scripts)(/|$)",
          message: "Production code must not import tests, scripts or historical evidence.",
        }],
      }],
    },
  },
  {
    // Repository cloning invokes Git with fixed argument arrays and no shell option.
    files: ["src/repository-clone.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        paths: [
          ...processLoaders, "vm", "node:vm", ...moduleLoaders,
          ...["child_process", "node:child_process"].map((name) => ({
            name, allowImportNames: ["execFile"], message: "Only execFile is approved for repository Git operations.",
          })),
        ],
        patterns: [privateSdk, {
          regex: "(^|/)(docs|test|tests|scripts)(/|$)",
          message: "Production code must not import tests, scripts or historical evidence.",
        }],
      }],
    },
  },
  {
    files: ["**/*.{ts,cts,mts}"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // The recommended typed preset permits narrowing assertions at input boundaries.
      "@typescript-eslint/no-unsafe-type-assertion": "error",
    },
  },
]);
