#!/usr/bin/env node
/**
 * Creates CommonJS type declarations (.d.cts) next to the ES module ones (.d.ts).
 *
 * Why: in a CommonJS TypeScript project, `import Stripe from "stripe"` loads Stripe's
 * CommonJS types. If this package's types loaded Stripe's ES module types instead,
 * TypeScript would see two different Stripe classes and reject the user's client.
 * The .d.cts files (used through the "require" condition) load Stripe the CommonJS way.
 *
 * The JavaScript itself stays a single ES module build: Node 20.19+ can require() it.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath, not URL.pathname: on Windows the pathname is "/E:/..." and breaks paths.
const DIST = fileURLToPath(new URL("../dist", import.meta.url));

async function* declarationFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* declarationFiles(full);
    else if (entry.name.endsWith(".d.ts")) yield full;
  }
}

let count = 0;
for await (const file of declarationFiles(DIST)) {
  const source = await readFile(file, "utf8");
  const converted = source
    // Relative imports point at the sibling .d.cts files.
    .replace(/(from\s+["'])(\.{1,2}\/[^"']+)\.js(["'])/g, "$1$2.cjs$3")
    // Stripe's CommonJS types use `export =`, which needs the require-style import.
    .replace(/import type Stripe from "stripe";/g, 'import Stripe = require("stripe");')
    .replace(/import Stripe from "stripe";/g, 'import Stripe = require("stripe");')
    // The source map points at the .d.ts map; CommonJS types don't need one.
    .replace(/\n\/\/# sourceMappingURL=.*$/m, "");
  await writeFile(file.replace(/\.d\.ts$/, ".d.cts"), converted);
  count += 1;
}
console.log(`emit-cts-types: wrote ${count} .d.cts files`);
