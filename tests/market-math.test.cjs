"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ema, rsi, macd, adx } = require("../market-math.js");

test("EMA uses SMA seed and exponential smoothing", () => {
  assert.equal(ema([1, 2, 3, 4, 5], 3), 4);
  assert.equal(ema([1, 2], 3), null);
});

test("Wilder RSI handles rising, falling and flat markets", () => {
  assert.equal(rsi(Array.from({ length: 15 }, (_, i) => i + 1)), 100);
  assert.equal(rsi(Array.from({ length: 15 }, (_, i) => 15 - i)), 0);
  assert.equal(rsi(Array(15).fill(100)), 50);
  assert.equal(rsi(Array(10).fill(100)), null);
});

test("MACD returns finite line, signal and histogram after warmup", () => {
  const result = macd(Array.from({ length: 60 }, (_, i) => 100 + i));
  assert.ok(result);
  assert.ok(Number.isFinite(result.line));
  assert.ok(Number.isFinite(result.signal));
  assert.ok(Number.isFinite(result.hist));
  assert.equal(macd(Array.from({ length: 30 }, (_, i) => i)), null);
});

test("Wilder ADX detects directional and non-directional test series", () => {
  const rising = Array.from({ length: 30 }, (_, i) => ({
    high: 101 + i, low: 99 + i, close: 100 + i
  }));
  const flat = Array.from({ length: 30 }, () => ({
    high: 101, low: 99, close: 100
  }));
  assert.equal(adx(rising, 14), 100);
  assert.equal(adx(flat, 14), 0);
  assert.equal(adx(rising.slice(0, 20), 14), null);
});
