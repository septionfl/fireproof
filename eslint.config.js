const eslint = require("@eslint/js");
const reactHooks = require("eslint-plugin-react-hooks");
const { defineConfig } = require("eslint/config");
const tseslint = require("typescript-eslint");

module.exports = defineConfig(
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: __dirname,
      },
    },
  },
  {
    // D-23 names these four as mandatory, so they stay errors even if the preset changes.
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
    },
  },
  {
    // Not the plugin's presets: they add its React Compiler rules and report exhaustive-deps as a
    // warning, which `eslint .` does not fail on (DECISIONS.md, "Catatan per task").
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
  {
    // package.json has no "type": "module", so Node loads this file as CommonJS, and it is
    // outside tsconfig.json, so the rules that need type information cannot run on it.
    files: ["eslint.config.js"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { sourceType: "commonjs", globals: { __dirname: "readonly" } },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
