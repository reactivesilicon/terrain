import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  // tsdown only auto-selects generators from the `typescript` package.
  dts: { generator: "tsrs" },
  target: "es2022",
  platform: "node",
  clean: true,
  minify: false,
  treeshake: true,
  hash: false,
  outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
});
