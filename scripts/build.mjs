#!/usr/bin/env node
import { build } from "esbuild";
import fs from "node:fs";

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  target: "es2022",
  outfile: "dist/index.js",
  minify: true,
  legalComments: "none",
  sourcemap: false,
  logLevel: "info",
});

const bytes = fs.statSync("dist/index.js").size;
console.log(`dist/index.js: ${(bytes / 1024).toFixed(1)} KiB`);
