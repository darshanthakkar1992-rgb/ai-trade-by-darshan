"use strict";

import { inflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const URLS = [
  "https://niftyindices.com/reports/monthly-reports",
  "https://www.niftyindices.com/reports/monthly-reports",
  "https://www.bseindices.com/robots.txt",
  "https://www.bseindices.com/sitemap.xml"
];

const SOURCE_FETCH_TIMEOUT_MS = 60000;
const SOURCE_FETCH_ATTEMPTS = 2;

async function fetchWithRetry(url, init = {}, timeoutMs = SOURCE_FETCH_TIMEOUT_MS) {
  let lastError = null;
  for (let attempt = 1; attempt <= SOURCE_FETCH_ATTEMPTS; attempt++) {
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: init.redirect || "follow"
      });
    } catch (error) {
      lastError = error;
      if (attempt < SOURCE_FETCH_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1500));
      }
    }
  }
  throw new Error("OFFICIAL_SOURCE_FETCH_FAILED_AFTER_RETRIES: " +
    String(lastError?.message || lastError).slice(0, 180));
}

async function fetchText(url) {
  const response = await fetchWithRetry(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
      "Accept": "text/html,application/xml,text/plain,*/*"
    }
  });
  const body = await response.text();
  return { status: response.status, finalUrl: response.url, body };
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
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error("INVALID_ZIP_CENTRAL_DIRECTORY_ENTRY");
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("INVALID_ZIP_LOCAL_FILE_HEADER: " + name);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(compressed) :
      method === 8 ? inflateRawSync(compressed) : null;
    if (!data) throw new Error("UNSUPPORTED_ZIP_COMPRESSION_" + method + ": " + name);
    if (data.length !== uncompressedSize) throw new Error("ZIP_SIZE_MISMATCH: " + name);
    files.push({ name, data });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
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

async function fetchOfficialNseMembers(index) {
  const urls = {
    NIFTY: "https://nsearchives.nseindia.com/content/indices/ind_nifty50list.csv",
    BANKNIFTY: "https://nsearchives.nseindia.com/content/indices/ind_niftybanklist.csv",
    FINNIFTY: "https://nsearchives.nseindia.com/content/indices/ind_niftyfinancelist.csv",
    MIDCPNIFTY: "https://www.niftyindices.com/IndexConstituent/ind_niftymidcapselect_list.csv"
  };
  const url = urls[index];
  if (!url) return { available: false, reason: "NO_OFFICIAL_NSE_MEMBER_URL" };
  const response = await fetchWithRetry(url, {
    headers: {
      "Accept": "text/csv,text/plain,*/*",
      "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
      "Referer": "https://www.niftyindices.com/"
    }
  });
  const text = await response.text();
  const lastModified = response.headers.get("Last-Modified");
  const asOf = lastModified && Number.isFinite(Date.parse(lastModified))
    ? new Date(lastModified).toISOString() : null;
  if (!response.ok) return {
    available: false, httpStatus: response.status, url,
    lastModified, preview: text.slice(0, 240).replace(/\\s+/g, " ")
  };
  const rows = parseCsv(text);
  const headers = rows.length ? Object.keys(rows[0]) : [];
  const members = rows.map(row => String(row.symbol || row.tradingsymbol || row.indexconstituent || "").trim().toUpperCase()).filter(Boolean);
  return {
    available: members.length >= 5 && Boolean(asOf),
    url, asOf, lastModified, memberCount: members.length,
    headers, preview: text.slice(0, 320).replace(/\\s+/g, " "),
    members
  };
}

async function inspectNseMidcapPage() {
  const url = "https://www.niftyindices.com/indices/equity/broad-based-indices/nifty-midcap-select-index";
  try {
    const page = await fetchText(url);
    const anchors = [...page.body.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)]
      .map(match => match[0])
      .filter(anchor => /constituent|download|\.csv/i.test(anchor));
    const scripts = unique([...page.body.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map(match => {
      try { return new URL(match[1], page.finalUrl).href; } catch { return null; }
    }));
    console.log("NSE MIDCAP OFFICIAL PAGE LINKS:", JSON.stringify({
      status: page.status, finalUrl: page.finalUrl, links: anchors.slice(-25), scripts
    }));
    for (const src of scripts) {
      if (!/niftyindices\.com/i.test(src)) continue;
      const response = await fetchText(src);
      if (response.status !== 200) continue;
      const text = response.body;
      const snippets = [];
      for (const match of text.matchAll(/IndexConstituent|Index Constituent|MidcapSelect|midcapselect|constituentDownload/ig)) {
        snippets.push(text.slice(Math.max(0, match.index - 260), Math.min(text.length, match.index + 520)).replace(/\s+/g, " "));
        if (snippets.length >= 12) break;
      }
      if (snippets.length) console.log("NSE MIDCAP PAGE SCRIPT LINKS:", JSON.stringify({ src, snippets }));
    }
  } catch (error) {
    console.log("NSE MIDCAP PAGE ERROR:", String(error?.message || error));
  }
}

async function inspectNse() {
  const page = await fetchText(URLS[0]);
  console.log("NSE REPORT PAGE:", JSON.stringify({
    status: page.status, finalUrl: page.finalUrl, bytes: page.body.length
  }));
  const html = page.body;
  const phrase = /Indices Market Capitalisation\s*&\s*Weightage|Market Capitalisation,\s*Weightage,\s*Beta/ig;
  const matches = [...html.matchAll(phrase)];
  for (const match of matches) {
    const start = Math.max(0, match.index - 700);
    const end = Math.min(html.length, match.index + 1100);
    console.log("NSE MATCH CONTEXT:", html.slice(start, end).replace(/\s+/g, " ").slice(0, 1800));
  }

  const anchors = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)].map(m => m[0]);
  const relevantAnchors = anchors.filter(tag => /weightage|capitalisation|market cap|\.zip|download/i.test(tag));
  console.log("NSE RELEVANT ANCHORS:", JSON.stringify(relevantAnchors.slice(0, 40)));

  const weightLink = relevantAnchors.find(tag =>
    /Indices Market Capitalisation/i.test(tag) && /\.zip/i.test(tag)
  );
  const weightHref = weightLink?.match(/href=["']([^"']+)["']/i)?.[1];
  if (weightHref) {
    const zipUrl = new URL(weightHref, page.finalUrl).href;
    const response = await fetchWithRetry(zipUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
        "Accept": "application/zip,application/octet-stream,*/*"
      }
    }, 90000);
    const zipBuffer = await response.arrayBuffer();
    console.log("NSE WEIGHT ZIP:", JSON.stringify({
      status: response.status, finalUrl: response.url,
      contentType: response.headers.get("content-type"),
      bytes: zipBuffer.byteLength
    }));
    if (response.ok && zipBuffer.byteLength > 0) {
      const files = readZipEntries(zipBuffer);
      console.log("NSE WEIGHT ZIP FILES:", JSON.stringify(files.map(file => ({
        name: file.name, bytes: file.data.length
      }))));
      for (const file of files) {
        if (!/^(NIFTY_50|NIFTY_Bank|NIFTY_Financial_Services|NIFTY_Midcap_Select)_Nov2026\.pdf$/i.test(file.name)) continue;
        const pdfPath = join(tmpdir(), file.name);
        writeFileSync(pdfPath, file.data);
        try {
          const pageInfo = execFileSync("pdfinfo", [pdfPath], {
            encoding: "utf8", timeout: 20000
          });
          const pageCount = Number(pageInfo.match(/^Pages:\s+(\d+)/m)?.[1] || 0);
          const extracted = execFileSync("pdftotext", ["-layout", pdfPath, "-"], {
            encoding: "utf8", timeout: 30000
          });
          const textLines = extracted.split(/\r?\n/).map(line => line.trimEnd()).filter(line => line.trim());
          const weights = [];
          let pendingWrappedWeight = null;
          for (const line of textLines) {
            const leading = line.length - line.trimStart().length;
            const trimmed = line.trim();
            const trailingText = trimmed.match(/([0-9]{1,3}(?:\.[0-9]{1,4})?)\s*$/)?.[1] || null;
            const trailingValue = trailingText == null ? NaN : Number(trailingText);
            const symbol = line.trimStart().match(/^([A-Z][A-Z0-9&.\-]{1,19})\b/)?.[1];

            // Some long company names are laid out with their weight on the
            // preceding visual line; retain only a decimal percentage for the
            // following symbol row, not integer close-price / market-cap cells.
            if (leading > 14 && Number.isFinite(trailingValue) &&
                trailingValue > 0 && trailingValue <= 100 && /\.\d{1,4}$/.test(trailingText || "")) {
              pendingWrappedWeight = trailingValue;
              continue;
            }
            if (leading > 14 || !symbol || symbol === "Symbol") continue;

            const inlineWeight = Number.isFinite(trailingValue) &&
              trailingValue > 0 && trailingValue <= 100 &&
              /\.\d{1,4}$/.test(trailingText || "")
                ? trailingValue : null;
            const weight = inlineWeight ?? pendingWrappedWeight;
            pendingWrappedWeight = null;
            if (!Number.isFinite(weight) || weight <= 0 || weight > 100) continue;
            if (weights.some(row => row.symbol === symbol)) continue;
            weights.push({ symbol, weight });
          }
          const indexByPdf = {
            "NIFTY_50_Nov2026.pdf": "NIFTY",
            "NIFTY_Bank_Nov2026.pdf": "BANKNIFTY",
            "NIFTY_Financial_Services_Nov2026.pdf": "FINNIFTY",
            "NIFTY_Midcap_Select_Nov2026.pdf": "MIDCPNIFTY"
          };
          const index = indexByPdf[file.name];
          let membership = { available: false };
          if (index) {
            try {
              const remote = await fetchOfficialNseMembers(index);
              const officialMembers = remote.members || [];
              const pdfSymbols = weights.map(row => row.symbol);
              membership = {
                available: remote.available,
                httpStatus: remote.httpStatus || 200,
                reason: remote.reason || null,
                sourceUrl: remote.url || null,
                lastModified: remote.lastModified || null,
                membershipAsOf: remote.asOf || null,
                csvHeaders: remote.headers || [],
                csvPreview: remote.preview || null,
                memberCount: remote.memberCount || 0,
                exactMembership: officialMembers.length === pdfSymbols.length &&
                  officialMembers.every(symbol => pdfSymbols.includes(symbol)) &&
                  pdfSymbols.every(symbol => officialMembers.includes(symbol)),
                missingFromPdf: officialMembers.filter(symbol => !pdfSymbols.includes(symbol)),
                extraInPdf: pdfSymbols.filter(symbol => !officialMembers.includes(symbol))
              };
            } catch (error) {
              membership = { available: false, error: String(error?.message || error).slice(0, 160) };
            }
          }
          const totalWeight = weights.reduce((sum, row) => sum + row.weight, 0);
          const asOfText = extracted.match(/November\s+\d{1,2},\s+\d{4}/)?.[0] || null;
          const expectedCounts = { NIFTY: 50, BANKNIFTY: 14, FINNIFTY: 20, MIDCPNIFTY: 25 };
          const asOf = asOfText ? new Date(asOfText).toISOString().slice(0, 10) : null;
          console.log("NSE INDEX WEIGHT PDF SUMMARY:", JSON.stringify({
            name: file.name, index, asOf, pageCount,
            constituentCount: weights.length,
            expectedConstituentCount: expectedCounts[index] || null,
            countMatchesExpected: weights.length === expectedCounts[index],
            totalWeight: Number(totalWeight.toFixed(4)),
            weightTotalWithinTolerance: Math.abs(totalWeight - 100) <= 0.5,
            membership, weights
          }));
        } catch (error) {
          console.log("NSE PDF TEXT EXTRACTION FAILED:", JSON.stringify({
            name: file.name, error: String(error?.message || error).slice(0, 400)
          }));
        }
      }
    }
  } else {
    console.log("NSE WEIGHT ZIP LINK NOT FOUND");
  }

  const scriptSrcs = unique([...html.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map(m => {
    try { return new URL(m[1], page.finalUrl).href; } catch { return null; }
  }));
  console.log("NSE SCRIPT SOURCES:", JSON.stringify(scriptSrcs));

  for (const src of scriptSrcs) {
    if (!/niftyindices\.com/i.test(src)) continue;
    try {
      const js = await fetchText(src);
      if (js.status !== 200) continue;
      const text = js.body;
      const found = /weightage|capitalisation|monthlyreports|monthly-reports|\.zip|download/i.test(text);
      if (!found) continue;
      const fragments = [];
      const re = /weightage|capitalisation|monthlyreports|monthly-reports|\.zip|download/ig;
      for (const match of text.matchAll(re)) {
        const at = match.index;
        fragments.push(text.slice(Math.max(0, at - 180), Math.min(text.length, at + 330)).replace(/\s+/g, " "));
        if (fragments.length >= 18) break;
      }
      console.log("NSE SCRIPT MATCHES:", JSON.stringify({ src, status: js.status, bytes: text.length, fragments }));
    } catch (error) {
      console.log("NSE SCRIPT FETCH ERROR:", src, String(error?.message || error));
    }
  }
}

async function inspectBseDiscovery() {
  let page = null;
  for (const url of URLS.slice(2)) {
    try {
      const result = await fetchText(url);
      console.log("BSE DISCOVERY RESOURCE:", JSON.stringify({
        url, status: result.status, finalUrl: result.finalUrl, bytes: result.body.length,
        excerpt: result.body.slice(0, 1800).replace(/\s+/g, " ")
      }));
      if (!page && result.body.includes("<html")) page = result;
    } catch (error) {
      console.log("BSE DISCOVERY ERROR:", url, String(error?.message || error));
    }
  }
  if (!page) return;
  // The Angular bundle declares ASIA_APIUrl as the site origin plus /AsiaIndexAPI.
  // Query the exact routes referenced by the official BSE Indices frontend.
  const bseApiBase = new URL("/AsiaIndexAPI", page.finalUrl).href;
  let bankexCode = null;
  const indexListUrl = bseApiBase + "/api/AsiaIndexList/w";
  try {
    const result = await fetchText(indexListUrl);
    let parsed = null;
    try { parsed = JSON.parse(result.body); } catch {}
    const indexRows = Array.isArray(parsed) ? parsed :
      Array.isArray(parsed?.Table) ? parsed.Table :
      Array.isArray(parsed?.table) ? parsed.table : [];
    const matches = indexRows.filter(row => /BANKEX/i.test(String(row.scname || row.IndexName || row.ScripName || "")));
    const sensex = indexRows.filter(row => /SENSEX/i.test(String(row.scname || row.IndexName || row.ScripName || "")));
    bankexCode = matches.length === 1 ? String(matches[0].sccode || matches[0].ScripCd || "") : null;
    console.log("BSE OFFICIAL INDEX CATALOGUE:", JSON.stringify({
      url: indexListUrl, status: result.status,
      indexCount: indexRows.length,
      bankexMatches: matches,
      sensexMatches: sensex.slice(0, 10)
    }));
  } catch (error) {
    console.log("BSE OFFICIAL INDEX CATALOGUE ERROR:", String(error?.message || error));
  }

  const bseProbes = [
    { label: "SENSEX", code: "16" },
    ...(bankexCode ? [{ label: "BANKEX", code: bankexCode }] : [])
  ];
  for (const item of bseProbes) {
    const url = bseApiBase + "/api/Codewise_Indices/w?code=" + encodeURIComponent(item.code);
    try {
      const result = await fetchText(url);
      let parsed = null;
      try { parsed = JSON.parse(result.body); } catch {}
      const rows = Array.isArray(parsed?.Table) ? parsed.Table : [];
      const dates = [...new Set(rows.map(row => String(row.TransDate || "").slice(0, 10)).filter(Boolean))];
      console.log("BSE OFFICIAL CONSTITUENTS:", JSON.stringify({
        label: item.label, code: item.code, url, status: result.status,
        memberCount: rows.length, dates,
        members: rows.map(row => ({
          symbol: row.SCRIPNAME, scripCode: row.SCRIP_CODE,
          sector: row.Industry_name
        }))
      }));
    } catch (error) {
      console.log("BSE OFFICIAL CONSTITUENTS ERROR:", item.label, String(error?.message || error));
    }
  }

  const scriptSrcs = unique([...page.body.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map(match => {
    try { return new URL(match[1], page.finalUrl).href; } catch { return null; }
  }));
  console.log("BSE SCRIPT SOURCES:", JSON.stringify(scriptSrcs));
  for (const code of [12, 16, 161]) {
    for (const kind of ["constituents", "indices-details"]) {
      const url = "https://www.bseindices.com/" + kind + "/code/" + code;
      try {
        const result = await fetchText(url);
        const body = result.body;
        console.log("BSE CANDIDATE ROUTE:", JSON.stringify({
          url, status: result.status,
          title: body.match(/<title[^>]*>(.*?)<\/title>/i)?.[1] || "",
          containsBankex: /BANKEX/i.test(body),
          containsKnownBankMembers: ["HDFC BANK", "ICICI BANK", "BANK OF BARODA"].filter(name => body.toUpperCase().includes(name)),
          bytes: body.length
        }));
      } catch (error) {
        console.log("BSE CANDIDATE ERROR:", url, String(error?.message || error));
      }
    }
  }
  for (const src of scriptSrcs) {
    if (!/bseindices\.com/i.test(src)) continue;
    try {
      const result = await fetchText(src);
      if (result.status !== 200) continue;
      const text = result.body;
      const baseMatches = [...text.matchAll(/ASIA_APIUrl\s*[:=]\s*["'`]([^"'`]+)["'`]/gi)]
        .slice(0, 10).map(match => match[1]);
      if (baseMatches.length) console.log("BSE API BASE CANDIDATES:", JSON.stringify({ src, baseMatches }));
      const apiMatches = [...text.matchAll(/["'`](\/api\/[A-Za-z0-9_/?=&.-]+)["'`]/gi)]
        .slice(0, 80).map(match => match[1]);
      if (apiMatches.length) console.log("BSE API ROUTE CANDIDATES:", JSON.stringify({ src, apiMatches }));
      for (const term of [
        "Codewise_Indices/w?code=",
        "Codewise_IndicesDownload/w?code=",
        "AsiaIndexDescriptionnew/w?indexcode=",
        "AsiaIndexList/w",
        "ConstituentDataTable",
        "ASIABaseUrl",
        "ASIA_APIUrl"
      ]) {
        const offsets = [];
        let cursor = 0;
        while (offsets.length < 6) {
          const at = text.toLowerCase().indexOf(term.toLowerCase(), cursor);
          if (at < 0) break;
          offsets.push(at);
          cursor = at + term.length;
        }
        for (const at of offsets) {
          console.log("BSE API DETAIL:", JSON.stringify({
            src, term, offset: at,
            snippet: text.slice(Math.max(0, at - 650), Math.min(text.length, at + 1300))
          }));
        }
      }
      for (const term of ["constituents", "Full Constituents", "BANKEX", "GetIndex"]) {
        const at = text.toLowerCase().indexOf(term.toLowerCase());
        if (at >= 0) console.log("BSE SOURCE SNIPPET:", JSON.stringify({
          src, term, snippet: text.slice(Math.max(0, at - 400), at + 900)
        }));
      }
      const regex = /BANKEX|constituents|indices-details|api\//ig;
      const fragments = [];
      for (const match of text.matchAll(regex)) {
        fragments.push(text.slice(Math.max(0, match.index - 150), Math.min(text.length, match.index + 360)).replace(/\s+/g, " "));
        if (fragments.length >= 12) break;
      }
      if (fragments.length) console.log("BSE SCRIPT MATCHES:", JSON.stringify({ src, bytes: text.length, fragments }));
    } catch (error) {
      console.log("BSE SCRIPT FETCH ERROR:", src, String(error?.message || error));
    }
  }
}


async function inspectBseWeightEndpoints() {
  const probes = [
    {
      label: "BSE legacy IndexWatch weight page",
      url: "https://www.bseindia.com/sensex/IndicesWatch_Weight.aspx?iname=BSE%20SENSEX&index_Code=16"
    },
    {
      label: "BSE official constituent download API",
      url: "https://www.bseindices.com/AsiaIndexAPI/api/Codewise_IndicesDownload/w?code=16"
    },
    {
      label: "BSE official SENSEX constituent JSON API",
      url: "https://www.bseindices.com/AsiaIndexAPI/api/Codewise_Indices/w?code=16"
    },
    {
      label: "BSE official SENSEX metadata API",
      url: "https://www.bseindices.com/AsiaIndexAPI/api/AsiaIndexDescriptionnew/w?indexcode=16"
    },
    {
      label: "BSE official BANKEX constituent download API",
      url: "https://www.bseindices.com/AsiaIndexAPI/api/Codewise_IndicesDownload/w?code=53"
    }
  ];

  for (const probe of probes) {
    try {
      const response = await fetchWithRetry(probe.url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
          "Accept": "application/json, text/csv, text/html, application/octet-stream, */*",
          "Referer": "https://www.bseindices.com/"
        }
      }, 30000);
      const bytes = await response.arrayBuffer();
      const data = Buffer.from(bytes);
      const contentType = response.headers.get("content-type") || "";
      const disposition = response.headers.get("content-disposition") || "";
      const looksZip = data.length >= 4 && data.readUInt32LE(0) === 0x04034b50;
      const looksOle = data.length >= 8 && data.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1";
      const preview = /json|text|html|xml|csv/i.test(contentType)
        ? data.toString("utf8").slice(0, 5000).replace(/\\s+/g, " ")
        : data.subarray(0, 96).toString("hex");
      let parsed = null;
      if (/json/i.test(contentType)) {
        try { parsed = JSON.parse(data.toString("utf8")); } catch {}
      }
      const serialized = parsed ? JSON.stringify(parsed) : preview;
      const hasWeightFields = /weightage|weight|index.?shares|free.?float|iwf/i.test(serialized);
      const hasCurrentMember = /SHRIRAM|511218/i.test(serialized);
      const hasRemovedMember = /TRENT|500251/i.test(serialized);
      const tableSummaries = parsed && typeof parsed === "object"
        ? Object.fromEntries(["Table3", "Table4", "Table5"].map(key => {
            const rows = Array.isArray(parsed[key]) ? parsed[key] : [];
            return [key, {
              rows: rows.length,
              fields: rows[0] ? Object.keys(rows[0]) : [],
              firstRows: rows.slice(0, 3)
            }];
          }))
        : null;
      if (probe.label === "BSE legacy IndexWatch weight page") {
        const html = data.toString("utf8");
        const scriptUrls = unique([...html.matchAll(/<script\\b[^>]*src=["']([^"']+)["']/gi)].map(match => {
          try { return new URL(match[1], response.url).href; } catch { return null; }
        })).filter(url => /bseindia\\.com/i.test(url));
        console.log("BSE LEGACY PAGE SCRIPT SOURCES:", JSON.stringify(scriptUrls));
        for (const scriptUrl of scriptUrls.slice(0, 20)) {
          try {
            const scriptResponse = await fetchWithRetry(scriptUrl, {
              headers: {
                "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
                "Accept": "application/javascript,text/javascript,*/*",
                "Referer": response.url
              }
            }, 30000);
            const scriptText = await scriptResponse.text();
            const fragments = [];
            const regex = /IndexWatch|IndicesWatch|IndexWeight|Weightage|index.?shares|free.?float|\\/api\\/[A-Za-z0-9_/?=&.-]+/ig;
            for (const match of scriptText.matchAll(regex)) {
              fragments.push(scriptText.slice(Math.max(0, match.index - 220),
                Math.min(scriptText.length, match.index + 520)).replace(/\\s+/g, " "));
              if (fragments.length >= 16) break;
            }
            if (fragments.length) {
              console.log("BSE LEGACY WEIGHT PAGE SCRIPT MATCHES:", JSON.stringify({
                scriptUrl, status: scriptResponse.status, bytes: scriptText.length, fragments
              }));
            }
          } catch (error) {
            console.log("BSE LEGACY SCRIPT ERROR:", scriptUrl,
              String(error?.message || error).slice(0, 180));
          }
        }
      }
      console.log("BSE WEIGHT SOURCE PROBE:", JSON.stringify({
        label: probe.label,
        requestedUrl: probe.url,
        finalUrl: response.url,
        status: response.status,
        contentType,
        disposition,
        bytes: data.length,
        looksZip,
        looksOle,
        hasWeightFields,
        hasCurrentMember,
        hasRemovedMember,
        parsedKeys: parsed && typeof parsed === "object" ? Object.keys(parsed) : [],
        tableSummaries,
        preview
      }));
    } catch (error) {
      console.log("BSE WEIGHT SOURCE PROBE ERROR:", JSON.stringify({
        label: probe.label,
        url: probe.url,
        error: String(error?.message || error).slice(0, 240)
      }));
    }
  }
}

const inspections = [
  ["NSE monthly-report weights", inspectNse],
  ["NSE Midcap Select constituent source", inspectNseMidcapPage],
  ["BSE official constituent-source discovery", inspectBseDiscovery],
  ["BSE official full-weight endpoint discovery", inspectBseWeightEndpoints]
];

const results = await Promise.allSettled(
  inspections.map(async ([label, inspect]) => {
    console.log("STARTING OFFICIAL SOURCE INSPECTION:", label);
    await inspect();
    console.log("COMPLETED OFFICIAL SOURCE INSPECTION:", label);
  })
);
const failures = results.flatMap((result, index) => result.status === "rejected"
  ? [{ label: inspections[index][0], error: String(result.reason?.message || result.reason) }]
  : []);
if (failures.length) {
  console.error("OFFICIAL WEIGHT SOURCE INSPECTION FAILED:", JSON.stringify(failures));
  process.exitCode = 1;
}
