import tseslint from "typescript-eslint";
import nostro from "./tools/eslint-plugin-nostro/src/index.js";

const packages = ["core", "cli", "client", "server", "store-conformance", "store-mysql", "store-postgres", "store-sqlite", "testkit"];

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/coverage/**", "**/node_modules/**", "**/*.d.ts"],
  },
  {
    files: ["**/*.ts"],
    languageOptions: { parser: tseslint.parser },
  },
  ...packages.flatMap((pkg) => [
    {
      files: [`packages/${pkg}/src/**/*.ts`],
      languageOptions: {
        parserOptions: {
          project: `./packages/${pkg}/tsconfig.json`,
          tsconfigRootDir: import.meta.dirname,
        },
      },
      plugins: { nostro },
      rules: {
        "nostro/no-number-money": "error",
        "nostro/no-asset-code-comparison": "error",
        "nostro/no-amount-number-field": "error",
      },
    },
    {
      files: [`packages/${pkg}/test/**/*.ts`, `packages/${pkg}/src/**/*.test.ts`],
      languageOptions: {
        parserOptions: {
          project: `./packages/${pkg}/tsconfig.test.json`,
          tsconfigRootDir: import.meta.dirname,
        },
      },
      plugins: { nostro },
      rules: {
        "nostro/no-number-money": "error",
        "nostro/no-asset-code-comparison": "error",
        "nostro/no-amount-number-field": "error",
      },
    },
  ]),
  {
    files: ["tools/eslint-plugin-nostro/**/*.ts"],
    languageOptions: {
      parserOptions: { project: false },
    },
  },
);
