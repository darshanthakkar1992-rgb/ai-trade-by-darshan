"use strict";

const URLS = [
  "https://niftyindices.com/reports/monthly-reports",
  "https://www.niftyindices.com/reports/monthly-reports",
  "https://www.bseindices.com/robots.txt",
  "https://www.bseindices.com/sitemap.xml"
];

async function fetchText(url) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; AITradeByDarshan/1.0)",
      "Accept": "text/html,application/xml,text/plain,*/*"
    },
    signal: AbortSignal.timeout(30000),
    redirect: "follow"
  });
  const body = await response.text();
  return { status: response.status, finalUrl: response.url, body };
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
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
  for (const url of URLS.slice(2)) {
    try {
      const result = await fetchText(url);
      console.log("BSE DISCOVERY RESOURCE:", JSON.stringify({
        url, status: result.status, finalUrl: result.finalUrl, bytes: result.body.length,
        excerpt: result.body.slice(0, 2400).replace(/\s+/g, " ")
      }));
    } catch (error) {
      console.log("BSE DISCOVERY ERROR:", url, String(error?.message || error));
    }
  }
}

Promise.all([inspectNse(), inspectBseDiscovery()]).catch(error => {
  console.error("OFFICIAL WEIGHT SOURCE INSPECTION FAILED:", error.message);
  process.exitCode = 1;
});
