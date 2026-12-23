// Only the list file is downloaded; the domain or address the person pastes never leaves the browser.

import { dbSelect, loadPhishingList, loadDrautList } from "./db.js";

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const HOST_CHARS_RE = /^[a-z0-9.-]+$/;

let neonEntriesPromise = null;

export function normalizeHost(input) {
  if (typeof input !== "string") {
    return null;
  }
  const raw = input.trim();
  if (!raw || /[\s\u0000-\u001f]/.test(raw)) {
    return null;
  }

  let toParse = raw;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      return null;
    }
  } else {
    toParse = `https://${raw}`;
  }

  let parsed;
  try {
    parsed = new URL(toParse);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  let host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("www.")) {
    host = host.slice(4);
  }

  if (!host || !host.includes(".") || host.startsWith(".") || host.includes("..")) {
    return null;
  }
  if (!HOST_CHARS_RE.test(host)) {
    return null;
  }

  return host;
}

function hostCandidates(host) {
  const parts = host.split(".");
  const out = [];
  for (let i = 0; i <= parts.length - 2; i += 1) {
    out.push(parts.slice(i).join("."));
  }
  return out;
}

function normalizeEntry(row) {
  if (!row || typeof row !== "object") {
    return null;
  }
  const kind = String(row.kind || "").trim().toLowerCase();
  if (kind !== "address" && kind !== "domain") {
    return null;
  }
  let value = "";
  if (kind === "domain") {
    value = normalizeHost(row.value) || String(row.value || "").trim().toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  } else {
    value = String(row.value || "").trim().toLowerCase();
  }
  if (!value) {
    return null;
  }
  return {
    kind,
    value,
    severity: row.severity === "block" ? "block" : "warn",
    reason: typeof row.reason === "string" ? row.reason : "",
    source: typeof row.source === "string" && row.source.trim() ? row.source.trim() : "Draut threat list",
    verifiedAt: typeof row.verifiedAt === "string"
      ? row.verifiedAt
      : (typeof row.verified_at === "string" ? row.verified_at : "")
  };
}

function loadNeonEntriesOnce() {
  if (neonEntriesPromise) {
    return neonEntriesPromise;
  }
  neonEntriesPromise = (async () => {
    try {
      const res = await dbSelect("/threat_entries?select=*&order=verified_at.desc&limit=200");
      if (!res || !res.ok || !Array.isArray(res.data)) {
        return { ok: false, entries: [] };
      }
      const normalized = [];
      for (const row of res.data) {
        const entry = normalizeEntry(row);
        if (entry) {
          normalized.push(entry);
        }
      }
      return { ok: true, entries: normalized };
    } catch {
      return { ok: false, entries: [] };
    }
  })();
  return neonEntriesPromise;
}

export async function drautEntries() {
  const [localResult, neonResult] = await Promise.all([
    loadDrautList(),
    loadNeonEntriesOnce()
  ]);

  if (!localResult.ok && !neonResult.ok) {
    return null;
  }

  const merged = [];
  const seen = new Set();

  if (localResult.ok && Array.isArray(localResult.entries)) {
    for (const row of localResult.entries) {
      const entry = normalizeEntry(row);
      if (!entry) {
        continue;
      }
      const key = `${entry.kind}:${entry.value}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(entry);
      }
    }
  }

  if (neonResult.ok && Array.isArray(neonResult.entries)) {
    for (const entry of neonResult.entries) {
      const key = `${entry.kind}:${entry.value}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(entry);
      }
    }
  }

  return merged;
}

export async function checkDomain(input) {
  const host = normalizeHost(input);
  if (!host) {
    return { status: "unavailable", host: null, matched: null, source: null };
  }

  const [phishingResult, entries] = await Promise.all([
    loadPhishingList(),
    drautEntries()
  ]);

  const candidates = hostCandidates(host);

  if (phishingResult.ok) {
    for (const candidate of candidates) {
      if (phishingResult.blacklist.has(candidate)) {
        return {
          status: "listed",
          host,
          matched: candidate,
          source: "MetaMask eth-phishing-detect"
        };
      }
    }
  }

  if (Array.isArray(entries)) {
    const domainMap = new Map();
    for (const entry of entries) {
      if (entry.kind === "domain" && !domainMap.has(entry.value)) {
        domainMap.set(entry.value, entry);
      }
    }
    for (const candidate of candidates) {
      const hit = domainMap.get(candidate);
      if (hit) {
        return {
          status: "listed",
          host,
          matched: candidate,
          source: hit.source || "Draut threat list"
        };
      }
    }
  }

  if (!phishingResult.ok) {
    return { status: "unavailable", host, matched: null, source: null };
  }

  for (const candidate of candidates) {
    if (phishingResult.whitelist.has(candidate)) {
      return {
        status: "clean",
        host,
        matched: candidate,
        source: "MetaMask eth-phishing-detect"
      };
    }
  }

  return { status: "clean", host, matched: null, source: null };
}

export async function checkAddress(address) {
  const addr = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (!ADDRESS_RE.test(addr)) {
    return { status: "unavailable", host: null, matched: null, source: null };
  }

  const entries = await drautEntries();
  if (entries === null) {
    return { status: "unavailable", host: addr, matched: null, source: null };
  }

  for (const entry of entries) {
    if (entry.kind === "address" && entry.value === addr) {
      return {
        status: "listed",
        host: addr,
        matched: addr,
        source: entry.source || "Draut threat list"
      };
    }
  }

  return { status: "clean", host: addr, matched: null, source: null };
}

export async function mirroredCount() {
  const result = await loadPhishingList();
  return result.ok ? result.count : null;
}

export async function initThreatCount() {
  loadNeonEntriesOnce();
  const count = await mirroredCount();
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("draut:threatcount", { detail: { count } }));
  }
  return count;
}
