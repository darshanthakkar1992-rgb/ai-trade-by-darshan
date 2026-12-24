"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

const workerSource = fs.readFileSync("cloudflare/worker.js", "utf8");

async function loadPolicy() {
  return import("../cloudflare/candle-cache-policy.mjs");
}

test("five-minute intraday cache expires exactly at the next completed cash-session candle", async () => {
  const { intradayCandleCacheTtlSeconds } = await loadPolicy();
  const beforeClose = Date.parse("2026-12-24T09:18:00+05:30");
  const justAfterClose = Date.parse("2026-12-24T09:20:30+05:30");

  assert.equal(intradayCandleCacheTtlSeconds(5, beforeClose), 120);
  assert.equal(intradayCandleCacheTtlSeconds(5, justAfterClose), 270);
});

test("higher timeframe intraday cache lasts only until its next possible completed candle", async () => {
  const { intradayCandleCacheTtlSeconds } = await loadPolicy();
  const at0920 = Date.parse("2026-12-24T09:20:00+05:30");
  const at0930 = Date.parse("2026-12-24T09:30:00+05:30");

  assert.equal(intradayCandleCacheTtlSeconds(15, at0920), 600);
  assert.equal(intradayCandleCacheTtlSeconds(30, at0920), 900);
  assert.equal(intradayCandleCacheTtlSeconds(60, at0930), 900);
  assert.equal(intradayCandleCacheTtlSeconds(240, at0930), 900);
});

test("intraday cache is short before the session and bounded after close/weekends", async () => {
  const { intradayCandleCacheTtlSeconds } = await loadPolicy();
  assert.equal(
    intradayCandleCacheTtlSeconds(5, Date.parse("2026-12-24T09:14:00+05:30")),
    15
  );
  assert.equal(
    intradayCandleCacheTtlSeconds(5, Date.parse("2026-12-24T15:31:00+05:30")),
    900
  );
  assert.equal(
    intradayCandleCacheTtlSeconds(5, Date.parse("2026-12-26T11:00:00+05:30")),
    900
  );
});

test("unsupported intervals keep the conservative short cache", async () => {
  const { intradayCandleCacheTtlSeconds } = await loadPolicy();
  assert.equal(intradayCandleCacheTtlSeconds(7, Date.parse("2026-12-24T10:00:00+05:30")), 15);
});

test("Worker uses the timeframe-aware TTL for index intraday candle requests", () => {
  assert.ok(workerSource.includes('import { intradayCandleCacheTtlSeconds } from "./candle-cache-policy.mjs"'));
  assert.ok(workerSource.includes("cacheTtlSeconds = 15"));
  assert.ok(workerSource.includes('headers.set("Cache-Control", "public, max-age=" + safeTtl)'));
  assert.ok(workerSource.includes("intradayCandleCacheTtlSeconds(Number(interval))"));
});
