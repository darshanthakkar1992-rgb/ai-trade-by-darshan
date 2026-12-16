"use strict";

import { inflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const REPORTS_URL = "https://www.niftyindices.com/reports/monthly-reports";
const SOURCE = "NSE_INDICES_MONTHLY_REPORT_WEIGHTAGE";
const INDEXES = {
  NIFTY: { prefix: "NIFTY_50", expected: 50, url: "https://nsearchives.nseindia.com/content/indices/ind_nifty50list.csv" },
  BANKNIFTY: { prefix: "NIFTY_Bank", expected: 14, url: "https://nsearchives.nseindia.com/content/indices/ind_niftybanklist.csv" },
  FINNIFTY: { prefix: "NIFTY_Financial_Services", expected: 20, url: "https://nsearchives.nseindia.com/content/indices/ind_niftyfinancelist.csv" },
  MIDCPNIFTY: { prefix: "NIFTY_Midcap_Select", expected: 25, url: "https://www.niftyindices.com/IndexConstituent/ind_niftymidcapselect_list.csv" }
};

async function fetchResponse(url, accept = "*/*") {
  return fetch(url, {
    headers: {
      Accept: accept,
      "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
      Referer: "https://www.niftyindices.com/"
    },
    signal: AbortSignal.timeout(45000),
    redirect: "follow"
  });
}

function readZipEntries(buffer) {
  const bytes = Buffer.from(buffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("ZIP_END_OF_CENTRAL_DIRECTORY_NOT_FOUND");
  const count = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error("INVALID_ZIP_DIRECTORY");
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("INVALID_ZIP_LOCAL_HEADER");
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(start, start + compressedSize);
    const data = method === 0 ? Buffer.from(compressed) :
      method === 8 ? inflateRawSync(compressed) : null;
    if (!data || data.length !== uncompressedSize) throw new Error("ZIP_ENTRY_INVALID: " + name);
    files.push({ name, data });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function parseCsv(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const parseLine = line => {
    const cells = [];
    let value = "", quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"' && quoted) { value += '"'; i++; }
      else if (ch === '"') quoted = !quoted;
      else if (ch === "," && !quoted) { cells.push(value.trim()); value = ""; }
      else value += ch;
    }
    cells.push(value.trim());
    return cells;
  };
  const headers = parseLine(lines[0]).map(value => value.toLowerCase().replace(/[^a-z]/g, ""));
  return lines.slice(1).map(line => {
    const cells = parseLine(line);
    const row = {};
    headers.forEach((key, index) => { row[key] = cells[index] || ""; });
    return row;
  });
}

function parseWeightPdf(path) {
  const info = execFileSync("pdfinfo", [path], { encoding: "utf8", timeout: 20000 });
  const pageCount = Number(info.match(/^Pages:\s+(\d+)/m)?.[1] || 0);
  const text = execFileSync("pdftotext", ["-layout", path, "-"], {
    encoding: "utf8", timeout: 30000
  });
  const weights = [];
  let pendingWrappedWeight = null;
  for (const line of text.split(/\r?\n/).map(value => value.trimEnd()).filter(value => value.trim())) {
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    const trailing = trimmed.match(/([0-9]{1,3}(?:\.[0-9]{1,4})?)\s*$/)?.[1] || null;
    const value = trailing == null ? NaN : Number(trailing);
    const symbol = line.trimStart().match(/^([A-Z][A-Z0-9&.\-]{1,19})\b/)?.[1];
    if (indent > 14 && Number.isFinite(value) && value > 0 && value <= 100 && /\.\d{1,4}$/.test(trailing || "")) {
      pendingWrappedWeight = value;
      continue;
    }
    if (indent > 14 || !symbol || symbol === "Symbol") continue;
    const inline = Number.isFinite(value) && value > 0 && value <= 100 &&
      /\.\d{1,4}$/.test(trailing || "") ? value : null;
    const weight = inline ?? pendingWrappedWeight;
    pendingWrappedWeight = null;
    if (!Number.isFinite(weight) || weight <= 0 || weight > 100) continue;
    if (!weights.some(row => row.symbol === symbol)) weights.push({ symbol, weight });
  }
  const dateText = text.match(/([A-Z][a-z]+\s+\d{1,2},\s+\d{4})/)?.[1] || null;
  const asOf = dateText && Number.isFinite(Date.parse(dateText))
    ? new Date(dateText).toISOString().slice(0, 10) : null;
  return { weights, pageCount, asOf };
}

function parseZipMonth(name) {
  const m = String(name).match(/indices_data([A-Za-z]{3})(\d{4})\.zip$/i);
  if (!m) return null;
  const month = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
  const year = Number(m[2]);
  const monthIndex = new Date(Date.parse(month + " 1, 2000")).getUTCMonth();
  return { token: month + year, time: Date.UTC(year, monthIndex, 1) };
}

function exactMembership(a, b) {
  return a.length === b.length && a.every(x => b.includes(x)) && b.every(x => a.includes(x));
}

async function main() {
  const reportsPage = await fetchResponse(REPORTS_URL, "text/html,*/*");
  if (!reportsPage.ok) throw new Error("NSE_REPORT_PAGE_HTTP_" + reportsPage.status);
  const html = await reportsPage.text();
  const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)].map(match => match[0]);
  const zips = [];
  for (const anchor of anchors) {
    const href = anchor.match(/href=["']([^"']+\.zip(?:\?[^"']*)?)["']/i)?.[1];
    if (!href || (!/Indices Market Capitalisation/i.test(anchor) && !/Weightage/i.test(anchor))) continue;
    const url = new URL(href, reportsPage.url).href;
    const month = parseZipMonth(new URL(url).pathname.split("/").at(-1));
    if (month) zips.push({ url, ...month });
  }
  zips.sort((a, b) => b.time - a.time);
  const latest = zips[0];
  if (!latest) throw new Error("LATEST_OFFICIAL_NSE_WEIGHT_ZIP_NOT_FOUND");

  const response = await fetchResponse(latest.url, "application/zip,application/octet-stream,*/*");
  if (!response.ok) throw new Error("NSE_WEIGHT_ZIP_HTTP_" + response.status);
  const files = readZipEntries(await response.arrayBuffer());
  const config = {};

  for (const [index, def] of Object.entries(INDEXES)) {
    const fileName = def.prefix + "_" + latest.token + ".pdf";
    const file = files.find(item => item.name.toLowerCase() === fileName.toLowerCase());
    if (!file) throw new Error(index + "_PDF_MISSING_" + fileName);
    const pdfPath = "/tmp/" + fileName;
    writeFileSync(pdfPath, file.data, { mode: 0o600 });
    const parsed = parseWeightPdf(pdfPath);
    const total = parsed.weights.reduce((sum, row) => sum + row.weight, 0);
    if (!parsed.asOf || parsed.weights.length !== def.expected ||
        Math.abs(total - 100) > 0.5) {
      throw new Error(index + "_PDF_COUNT_TOTAL_OR_ASOF_INVALID: " +
        JSON.stringify({ asOf: parsed.asOf, count: parsed.weights.length, total: Number(total.toFixed(4)) }));
    }
    const age = Date.now() - Date.parse(parsed.asOf + "T00:00:00Z");
    if (age < -86400000 || age > 45 * 86400000) throw new Error(index + "_WEIGHT_DATE_STALE");

    const membersResponse = await fetchResponse(def.url, "text/csv,text/plain,*/*");
    if (!membersResponse.ok) throw new Error(index + "_MEMBERS_HTTP_" + membersResponse.status);
    const lastModified = membersResponse.headers.get("Last-Modified");
    if (!lastModified || !Number.isFinite(Date.parse(lastModified))) {
      throw new Error(index + "_MEMBERS_ASOF_HEADER_MISSING");
    }
    const memberRows = parseCsv(await membersResponse.text());
    const members = memberRows.map(row => String(row.symbol || row.tradingsymbol || "").trim().toUpperCase()).filter(Boolean);
    const symbols = parsed.weights.map(row => row.symbol);
    if (members.length !== def.expected || !exactMembership(symbols, members)) {
      throw new Error(index + "_EXACT_MEMBERSHIP_MISMATCH: " +
        JSON.stringify({
          memberCount: members.length, weightCount: symbols.length,
          missing: members.filter(symbol => !symbols.includes(symbol)),
          extra: symbols.filter(symbol => !members.includes(symbol))
        }));
    }
    config[index] = {
      source: SOURCE,
      asOf: parsed.asOf,
      constituents: parsed.weights
    };
    console.log("VERIFIED MONTHLY INDEX WEIGHTS:", JSON.stringify({
      index, asOf: parsed.asOf, count: parsed.weights.length,
      total: Number(total.toFixed(4)), membershipExact: true,
      memberListLastModified: lastModified
    }));
  }

  const json = JSON.stringify(config);
  const outputPath = process.env.NSE_WEIGHTS_OUTPUT || "/tmp/official-index-weights.json";
  writeFileSync(outputPath, json, { mode: 0o600 });
  console.log("PRIVATE WORKER WEIGHT SECRET READY:", JSON.stringify({
    archive: latest.url, month: latest.token,
    indexes: Object.keys(config), bytes: Buffer.byteLength(json)
  }));
}

main().catch(error => {
  console.error("NSE WEIGHT CONFIG BUILD FAILED:", error.message);
  process.exitCode = 1;
});
