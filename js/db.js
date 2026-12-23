export const NEON_URL = "https://ep-bitter-hat-bncd3n3m.apirest.c-10.us-east-2.aws.neon.tech/neondb/rest/v1";
export const NEON_AUTH = "https://ep-bitter-hat-bncd3n3m.neonauth.c-10.us-east-2.aws.neon.tech/neondb/auth";
export const REGISTRY_ADDRESS = "0xfC5f2E62aAa404146e78BaaB4490f4431711417a";
export const PAYMENTS_ADDRESS = "0x3ec771D484174b3341d5e49078a839Fd4C4eAd39";

const PHISHING_LIST_URL = "https://raw.githubusercontent.com/MetaMask/eth-phishing-detect/main/src/config.json";
const DRAUT_LIST_URL = "data/threats.json";
const FETCH_TIMEOUT_MS = 20000;
const RETRY_DELAY_MS = 800;

export let neonEnabled = false;

let anonTokenPromise = null;
let phishingListPromise = null;
let drautListPromise = null;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractToken(payload) {
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const candidate =
    payload.token ??
    payload.access_token ??
    payload.accessToken ??
    payload.jwt ??
    null;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(url, options = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, options, FETCH_TIMEOUT_MS);
      if ((res.status === 429 || res.status === 503) && attempt === 0) {
        await delay(RETRY_DELAY_MS);
        continue;
      }
      return { ok: true, res };
    } catch (err) {
      if (attempt === 0) {
        await delay(RETRY_DELAY_MS);
        continue;
      }
      return { ok: false, error: err && err.name === "AbortError" ? "timeout" : "network" };
    }
  }
  return { ok: false, error: "network" };
}

export async function getAnonToken() {
  if (anonTokenPromise) {
    return anonTokenPromise;
  }
  anonTokenPromise = (async () => {
    try {
      const res = await fetchWithTimeout(`${NEON_AUTH}/token/anonymous`, {
        method: "GET",
        headers: { Accept: "application/json" }
      }, 10000);
      if (!res.ok) {
        return null;
      }
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      const token = extractToken(parsed);
      if (!token) {
        return null;
      }
      neonEnabled = true;
      return token;
    } catch {
      return null;
    }
  })();
  return anonTokenPromise;
}

export async function dbSelect(path, extraHeaders) {
  try {
    const token = await getAnonToken();
    if (!token) {
      return { ok: false, off: true };
    }
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(extraHeaders || {})
    };
    const res = await fetchWithTimeout(`${NEON_URL}${path}`, {
      method: "GET",
      headers
    }, 15000);
    if (!res.ok) {
      return { ok: false, status: res.status };
    }
    const data = await res.json();
    const range = res.headers && typeof res.headers.get === "function"
      ? res.headers.get("content-range")
      : null;
    return { ok: true, data, range };
  } catch {
    return { ok: false, status: 0 };
  }
}

export async function dbInsert(table, rows, extraHeaders) {
  try {
    const token = await getAnonToken();
    if (!token) {
      return { ok: false, off: true };
    }
    const cleanTable = String(table).replace(/^\/+/, "");
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(extraHeaders || {})
    };
    const res = await fetchWithTimeout(`${NEON_URL}/${cleanTable}`, {
      method: "POST",
      headers,
      body: JSON.stringify(rows)
    }, 15000);
    if (!res.ok) {
      return { ok: false, status: res.status };
    }
    const text = await res.text();
    let data = null;
    if (text && text.trim().length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

function normalizeListDomain(value) {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim().toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
}

export function loadPhishingList() {
  if (phishingListPromise) {
    return phishingListPromise;
  }
  phishingListPromise = (async () => {
    try {
      const result = await fetchWithRetry(PHISHING_LIST_URL, {
        method: "GET",
        headers: { Accept: "application/json" }
      });
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      if (!result.res.ok) {
        return { ok: false, error: `http_${result.res.status}` };
      }
      const json = await result.res.json();
      const rawBlacklist = Array.isArray(json && json.blacklist) ? json.blacklist : [];
      const rawWhitelist = Array.isArray(json && json.whitelist) ? json.whitelist : [];
      const blacklist = new Set();
      const whitelist = new Set();
      for (const item of rawBlacklist) {
        const normalized = normalizeListDomain(item);
        if (normalized) {
          blacklist.add(normalized);
        }
      }
      for (const item of rawWhitelist) {
        const normalized = normalizeListDomain(item);
        if (normalized) {
          whitelist.add(normalized);
        }
      }
      return { ok: true, blacklist, whitelist, count: blacklist.size };
    } catch {
      return { ok: false, error: "parse" };
    }
  })();
  return phishingListPromise;
}

export function loadDrautList() {
  if (drautListPromise) {
    return drautListPromise;
  }
  drautListPromise = (async () => {
    try {
      const result = await fetchWithRetry(DRAUT_LIST_URL, {
        method: "GET",
        headers: { Accept: "application/json" }
      });
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      if (!result.res.ok) {
        return { ok: false, error: `http_${result.res.status}` };
      }
      const json = await result.res.json();
      if (!json || !Array.isArray(json.entries)) {
        return { ok: false, error: "format" };
      }
      return { ok: true, entries: json.entries };
    } catch {
      return { ok: false, error: "parse" };
    }
  })();
  return drautListPromise;
}
