"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const worker = fs.readFileSync("cloudflare/worker.js", "utf8");

test("multi-index option-chain accepts ISO expiry dates", () => {
  const allowedExpiryFixed = String.raw\`far_month|\\d{4}-\\d{2}-\\d{2}\`;
  const dateCheckFixed = String.raw\`!/^\\d{4}-\\d{2}-\\d{2}$/.test(expiry)\`;
  const allowedExpiryDoubleEscaped = String.raw\`far_month|\\\\d{4}-\\\\d{2}-\\\\d{2}\`;
  const dateCheckDoubleEscaped = String.raw\`!/^\\\\d{4}-\\\\d{2}-\\\\d{2}$/.test(expiry)\`;
  assert.ok(worker.includes(allowedExpiryFixed), "API allowlist must use digit tokens");
  assert.ok(worker.includes(dateCheckFixed), "date selector must recognize YYYY-MM-DD");
  assert.ok(!worker.includes(allowedExpiryDoubleEscaped), "API allowlist must not be double-escaped");
  assert.ok(!worker.includes(dateCheckDoubleEscaped), "date selector must not be double-escaped");

  const expiryPattern = new RegExp(String.raw\`^(current_week|next_week|far_week|current_month|next_month|far_month|\\d{4}-\\d{2}-\\d{2})$\`);
  assert.equal(expiryPattern.test("2026-12-31"), true);
  assert.equal(expiryPattern.test("current_week"), true);
});
