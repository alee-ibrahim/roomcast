import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/seed-demo.ts"],
  format: "esm",
  platform: "node",
  target: "node26",
  fixedExtension: true,
  dts: false,
  sourcemap: true,
});
