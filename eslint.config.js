import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "problems/**", "judge-selftest/**", ".epiq/**", "spikes/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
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
