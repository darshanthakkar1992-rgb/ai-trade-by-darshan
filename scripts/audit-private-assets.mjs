"use strict";

import { readFileSync } from "node:fs";

const files = [
  "index.html",
  "dashboard-layout.js",
  "dashboard-market-levels.js",
  "styles.css",
  "manifest.json",
  "script.js",
  "sw.js",
  "market-calendar.js",
  "market-math.js",
  "multi-market-config.js",
  "multi-market-scanner.js",
  "multi-index-price-action.js",
  "multi-index-breadth.js",
  "multi-index-option-engine.js",
  "multi-index-paper-trading.js",
  "icon-192.png",
  "icon-512.png"
];

const mismatches = [];
for (const file of files) {
  const source = readFileSync(file);
  const bundled = readFileSync("cloudflare/public/" + file);
  if (!source.equals(bundled)) mismatches.push(file);
}

if (mismatches.length) {
  console.error("PRIVATE ASSET AUDIT: FAILED • out-of-sync assets:", mismatches.join(", "));
  process.exitCode = 1;
} else {
  console.log("PRIVATE ASSET AUDIT: PASS • all browser assets match the Worker bundle");
}
