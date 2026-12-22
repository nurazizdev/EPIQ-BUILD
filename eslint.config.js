import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "problems/*/reference/**",
      "judge-selftest/reference/**",
      ".epiq/**",
      "spikes/**",
      "apps/web/.next/**",
      "apps/web/out/**",
      "apps/web/next-env.d.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // Problem checkers run in the tester sandbox: type-only imports from the SDK, nothing else from the workspace.
    files: ["problems/*/tests/**/*.ts", "judge-selftest/tests/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: ["@epiq/*"] }],
      "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
    },
  },
  {
    // k6 scripts run in k6's JavaScript runtime, which provides these globals.
    files: ["**/*.k6.js"],
    languageOptions: {
      sourceType: "module",
      globals: { __ENV: "readonly", __VU: "readonly", __ITER: "readonly", open: "readonly" },
    },
  },
  {
    // The checker SDK runs standalone inside the tester sandbox: it must not import workspace packages.
    files: ["packages/checker-sdk/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: ["@epiq/*"] }],
    },
  },
);
