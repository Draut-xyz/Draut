/**
 * Draut threat list page logic.
 * - Shows Draut confirmed entries first, then MetaMask mirrored phishing hosts.
 * - Renders 50 rows at a time with 250ms debounced filtering (never builds 126k DOM nodes).
 * - Reads on-chain registry root() and version() using eth_call and BigInt only.
 * - Secret guard runs before any check, storage write, or network request on report submit.
 */

import { qs, qsa, el, copyButton, toast } from './ui.js';
import { neonEnabled, getAnonToken, dbInsert, loadPhishingList } from './db.js';
import { normalizeHost, mirroredCount, drautEntries } from './threats.js';
import { ethCall } from './chain.js';
import { wallet } from './wallet.js';

export const NEON_URL = 'https://ep-bitter-hat-bncd3n3m.apirest.c-10.us-east-2.aws.neon.tech/neondb/rest/v1';
export const NEON_AUTH = 'https://ep-bitter-hat-bncd3n3m.neonauth.c-10.us-east-2.aws.neon.tech/neondb/auth';
export const REGISTRY_ADDRESS = '0xfC5f2E62aAa404146e78BaaB4490f4431711417a';
export const PAYMENTS_ADDRESS = '0x3ec771D484174b3341d5e49078a839Fd4C4eAd39';

const SEL_ROOT = '0xebf0c717';
const SEL_VERSION = '0x54fd4d50';
const ZERO_ROOT = '0x' + '0'.repeat(64);
const PAGE_SIZE = 50;
const DEBOUNCE_MS = 250;
const LOCAL_REPORTS_KEY = 'draut.reports';

const TX_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export const SECRET_BLOCK_MESSAGE =
  'This looks like a secret. Never paste a seed phrase or a private key anywhere, including here. Anyone who asks for it is stealing from you.';
export const SAVED_LOCAL_MESSAGE =
  'Saved on this device. Draut did not receive it, so nothing was sent.';

const KIND_CONFIG = Object.freeze({
  tx: {
    label: 'Transaction hash',
    placeholder: '0x...',
    pattern: '^0x[0-9a-fA-F]{64}$',
  },
  address: {
    label: 'Wallet or contract address',
    placeholder: '0x...',
    pattern: '^0x[0-9a-fA-F]{40}$',
  },
  site: {
    label: 'Link or host',
    placeholder: 'https://example.com or example.com',
    pattern: '',
  },
});

const numberFormatter = new Intl.NumberFormat('en-US');

/* ============================================================
 * Pure helpers (testable in Node without DOM)
 * ============================================================ */

export function looksLikeSecret(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  const withoutPrefix = /^0x/i.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]{64}$/.test(withoutPrefix)) {
    return true;
  }

  const words = trimmed.split(/\s+/);
  if (words.length === 12 || words.length === 24) {
    if (words.every((w) => /^[a-z]{2,16}$/.test(w))) {
      return true;
    }
  }

  return false;
}

export function validateReportValue(kind, raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return false;
  if (kind === 'tx') return TX_RE.test(text);
  if (kind === 'address') return ADDRESS_RE.test(text);
  if (kind === 'site') return normalizeHost(text) !== null;
  return false;
}

export function normalizeReportValue(kind, raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (kind === 'site') {
    const host = normalizeHost(text);
    return host ? host.toLowerCase() : text.toLowerCase();
  }
  return text.toLowerCase();
}

export function parseRegistryRoot(rawHex) {
  if (typeof rawHex !== 'string') return null;
  const hex = rawHex.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hex)) return null;
  return { root: hex, isZero: hex === ZERO_ROOT };
}

export function parseRegistryVersion(rawHex) {
  if (typeof rawHex !== 'string') return null;
  const hex = rawHex.trim().toLowerCase();
  if (!/^0x[0-9a-f]{1,64}$/.test(hex)) return null;
  try {
    return BigInt(hex).toString();
  } catch {
    return null;
  }
}

export function relativeDate(isoOrDate) {
  if (!isoOrDate) return '—';
  const date = new Date(isoOrDate);
  const time = date.getTime();
  if (Number.isNaN(time)) return '—';

  const diffSec = Math.round((Date.now() - time) / 1000);
  const absSec = Math.abs(diffSec);

  if (absSec < 60) return 'just now';
  if (absSec < 3600) {
    const m = Math.floor(absSec / 60);
    return diffSec >= 0 ? `${m}m ago` : `in ${m}m`;
  }
  if (absSec < 86400) {
    const h = Math.floor(absSec / 3600);
    return diffSec >= 0 ? `${h}h ago` : `in ${h}h`;
  }
  if (absSec < 86400 * 30) {
    const d = Math.floor(absSec / 86400);
    return diffSec >= 0 ? `${d}d ago` : `in ${d}d`;
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Collect up to `limit` matching rows from Draut entries first, then mirrored hosts.
 * Stops scanning as soon as `limit + 1` matches are found so 126k rows are never built at once.
 */
export function collectPageRows(drautList, mirroredHosts, query, limit) {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const rows = [];
  let hasMore = false;
  const maxCheck = Math.max(1, limit);

  if (Array.isArray(drautList)) {
    for (const entry of drautList) {
      const value = String(entry.value || '').toLowerCase();
      if (q && !value.includes(q)) continue;
      if (rows.length >= maxCheck) {
        hasMore = true;
        return { rows, hasMore };
      }
      rows.push({
        source: 'draut',
        kind: entry.kind === 'address' ? 'ADDRESS' : 'SITE',
        value,
        why: entry.reason || '—',
        confirmed: relativeDate(entry.verifiedAt),
      });
    }
  }

  if (Array.isArray(mirroredHosts)) {
    for (const host of mirroredHosts) {
      if (q && !host.includes(q)) continue;
      if (rows.length >= maxCheck) {
        hasMore = true;
        return { rows, hasMore };
      }
      rows.push({
        source: 'mirrored',
        kind: 'SITE',
        value: host,
        why: "Listed on MetaMask's phishing list",
        confirmed: '—',
      });
    }
  }

  return { rows, hasMore };
}

/* ============================================================
 * Local reports storage
 * ============================================================ */

function readLocalReports() {
  try {
    const raw = localStorage.getItem(LOCAL_REPORTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalReports(items) {
  try {
    localStorage.setItem(LOCAL_REPORTS_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

function makeReportId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `r-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/* ============================================================
 * Page state & DOM wiring
 * ============================================================ */

let state = {
  draut: null, // null = failed/loading, array = loaded
  drautLoaded: false,
  mirrored: null, // null = failed/loading, array of lowercase host strings
  mirroredLoaded: false,
  query: '',
  visibleLimit: PAGE_SIZE,
};

let debounceTimer = null;

function setStatDisplay(id, value, loaded) {
  const node = qs(id);
  if (!node) return;
  if (!loaded || value === null || value === undefined) {
    node.textContent = '—';
    return;
  }
  node.textContent = numberFormatter.format(value);
}

function renderLoadNotice() {
  const slot = qs('#threats-load-notice');
  if (!slot) return;
  slot.textContent = '';

  const messages = [];
  if (state.mirroredLoaded && state.mirrored === null) {
    messages.push('Could not load the mirrored MetaMask list right now.');
  }
  if (state.drautLoaded && state.draut === null) {
    messages.push('Could not load the Draut list right now.');
  }
  if (messages.length === 0) return;

  const retryBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-compact',
    text: 'Retry',
    onClick: () => {
      retryBtn.disabled = true;
      loadLists();
    },
  });

  slot.appendChild(
    el('p', { class: 'th-notice', role: 'alert' }, [
      el('span', { text: messages.join(' ') }),
      retryBtn,
    ])
  );
}

function renderTable() {
  const tbody = qs('#threats-tbody');
  const drautEmptyEl = qs('#threats-draut-empty');
  const noMatchesEl = qs('#threats-no-matches');
  const loadMoreBtn = qs('#threats-load-more');
  const showingEl = qs('#threats-showing');
  if (!tbody) return;

  const q = state.query.trim();
  const hasDrautEntries = Array.isArray(state.draut) && state.draut.length > 0;
  const drautKnownEmpty = state.drautLoaded && Array.isArray(state.draut) && state.draut.length === 0;

  if (drautEmptyEl) {
    drautEmptyEl.hidden = !(drautKnownEmpty && !q);
  }

  const { rows, hasMore } = collectPageRows(
    state.draut,
    state.mirrored,
    state.query,
    state.visibleLimit
  );

  const frag = document.createDocumentFragment();
  for (const row of rows) {
    const isDraut = row.source === 'draut';
    const tr = el('tr', {}, [
      el('td', { 'data-label': 'Kind' }, [
        el('div', { class: 'th-chips' }, [
          el('span', { class: 'chip', text: row.kind }),
          el('span', {
            class: isDraut ? 'chip chip-solid' : 'chip',
            text: isDraut ? 'DRAUT' : 'MIRRORED',
          }),
        ]),
      ]),
      el('td', { 'data-label': 'Value' }, [
        el('div', { class: 'th-value-cell' }, [
          el('span', { class: 'th-value-text', text: row.value }),
          copyButton(row.value, 'Copy'),
        ]),
      ]),
      el('td', { 'data-label': 'Why' }, [
        el('span', { class: 'th-why-text', text: row.why }),
      ]),
      el('td', { 'data-label': 'Confirmed' }, [
        el('span', { class: 'th-confirmed-text', text: row.confirmed }),
      ]),
    ]);
    frag.appendChild(tr);
  }

  tbody.replaceChildren(frag);

  const anySourceLoaded = state.drautLoaded || state.mirroredLoaded;
  const showNoMatches = anySourceLoaded && rows.length === 0 && (Boolean(q) || hasDrautEntries || Array.isArray(state.mirrored));
  if (noMatchesEl) {
    noMatchesEl.hidden = !(showNoMatches && !(drautKnownEmpty && !q && (!state.mirrored || state.mirrored.length === 0)));
  }

  if (loadMoreBtn) {
    loadMoreBtn.hidden = !hasMore;
  }

  if (showingEl) {
    if (!anySourceLoaded) {
      showingEl.textContent = 'Loading lists...';
    } else if (rows.length === 0) {
      showingEl.textContent = q ? '0 matches' : '';
    } else {
      showingEl.textContent = `Showing ${numberFormatter.format(rows.length)}${hasMore ? '+' : ''}`;
    }
  }
}

async function loadLists() {
  const [countResult, phishingResult, drautResult] = await Promise.all([
    mirroredCount(),
    loadPhishingList(),
    drautEntries(),
  ]);

  state.mirroredLoaded = true;
  if (phishingResult.ok && phishingResult.blacklist instanceof Set) {
    state.mirrored = Array.from(phishingResult.blacklist);
    setStatDisplay('#stat-mirrored-count', countResult !== null ? countResult : state.mirrored.length, true);
  } else {
    state.mirrored = null;
    setStatDisplay('#stat-mirrored-count', null, false);
  }

  state.drautLoaded = true;
  if (Array.isArray(drautResult)) {
    state.draut = drautResult;
    setStatDisplay('#stat-draut-count', drautResult.length, true);
  } else {
    state.draut = null;
    setStatDisplay('#stat-draut-count', null, false);
  }

  renderLoadNotice();
  renderTable();
}

/* ============================================================
 * Proof panel (on-chain registry root + version + JSON download)
 * ============================================================ */

function renderProofFailure(slot) {
  if (!slot) return;
  const retryBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-compact',
    text: 'Retry',
    onClick: () => loadRegistryProof(),
  });
  slot.replaceChildren(
    el('p', { class: 'th-proof-val', text: 'Could not read the registry right now.' }),
    retryBtn
  );
}

async function loadRegistryProof() {
  const rootSlot = qs('#proof-root-slot');
  const versionSlot = qs('#proof-version-slot');
  const registrySlot = qs('#proof-registry-slot');

  if (registrySlot) {
    registrySlot.replaceChildren(
      el('p', { class: 'th-proof-val', text: REGISTRY_ADDRESS }),
      copyButton(REGISTRY_ADDRESS, 'Copy')
    );
  }

  if (rootSlot) {
    rootSlot.replaceChildren(el('p', { class: 'th-proof-val', text: 'Reading...' }));
  }
  if (versionSlot) {
    versionSlot.replaceChildren(el('p', { class: 'th-proof-val', text: 'Reading...' }));
  }

  const [rootRes, verRes] = await Promise.all([
    ethCall(REGISTRY_ADDRESS, SEL_ROOT),
    ethCall(REGISTRY_ADDRESS, SEL_VERSION),
  ]);

  if (rootSlot) {
    const parsedRoot = !rootRes.error ? parseRegistryRoot(rootRes.result) : null;
    if (!parsedRoot) {
      renderProofFailure(rootSlot);
    } else if (parsedRoot.isZero) {
      rootSlot.replaceChildren(
        el('div', { class: 'th-proof-main' }, [
          el('p', { class: 'th-proof-val', text: parsedRoot.root }),
          el('p', {
            class: 'th-proof-sub',
            text: 'No root published yet. It goes up when the first report is confirmed.',
          }),
        ]),
        copyButton(parsedRoot.root, 'Copy')
      );
    } else {
      rootSlot.replaceChildren(
        el('p', { class: 'th-proof-val', text: parsedRoot.root }),
        copyButton(parsedRoot.root, 'Copy')
      );
    }
  }

  if (versionSlot) {
    const parsedVer = !verRes.error ? parseRegistryVersion(verRes.result) : null;
    if (parsedVer === null) {
      renderProofFailure(versionSlot);
    } else {
      versionSlot.replaceChildren(el('p', { class: 'th-proof-val', text: parsedVer }));
    }
  }
}

async function handleDownloadJson() {
  let entries = state.draut;
  if (!state.drautLoaded) {
    entries = await drautEntries();
  }
  if (!Array.isArray(entries)) {
    toast('Could not download the Draut list right now. Please try again.');
    return;
  }

  const payload = {
    version: 1,
    updated: new Date().toISOString().slice(0, 10),
    entries,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = el('a', {
    href: url,
    download: 'draut-threats.json',
    class: 'sr-only',
  });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ============================================================
 * Report form & local reports
 * ============================================================ */

function getSelectedKind() {
  const checked = qs('input[name="report-kind"]:checked');
  const val = checked ? checked.value : 'tx';
  return val === 'address' || val === 'site' ? val : 'tx';
}

function setReportStatus(message) {
  const slot = qs('#report-status');
  if (!slot) return;
  slot.textContent = '';
  if (!message) return;
  slot.appendChild(el('p', { class: 'th-form-msg', text: message }));
}

function renderLocalReports() {
  const container = qs('#your-reports-container');
  if (!container) return;

  const items = readLocalReports();
  if (items.length === 0) {
    container.replaceChildren(
      el('p', { class: 'th-empty-row th-local-empty', text: 'No reports saved on this device.' })
    );
    return;
  }

  const list = el('ul', { class: 'th-local-list' });
  for (const item of items) {
    const kindLabel =
      item.kind === 'address' ? 'ADDRESS' : item.kind === 'site' ? 'SITE' : 'TX';
    const removeBtn = el('button', {
      type: 'button',
      class: 'btn-secondary btn-compact',
      text: 'Remove',
      onClick: () => {
        const next = readLocalReports().filter((r) => r.id !== item.id);
        writeLocalReports(next);
        renderLocalReports();
      },
    });

    list.appendChild(
      el('li', { class: 'th-local-item' }, [
        el('div', { class: 'th-local-body' }, [
          el('div', { class: 'th-local-meta' }, [
            el('span', { class: 'chip', text: kindLabel }),
            el('span', { class: 'chip', text: 'ON THIS DEVICE' }),
            el('span', { class: 'th-local-date', text: relativeDate(item.createdAt) }),
          ]),
          el('span', { class: 'th-value-text', text: String(item.value || '') }),
          item.note ? el('p', { class: 'th-local-note', text: String(item.note) }) : null,
        ]),
        removeBtn,
      ])
    );
  }

  container.replaceChildren(list);
}

function isAlreadyOnDrautList(kind, normalizedValue) {
  if (!Array.isArray(state.draut)) return false;
  if (kind === 'address') {
    return state.draut.some(
      (entry) => entry.kind === 'address' && String(entry.value || '').toLowerCase() === normalizedValue
    );
  }
  if (kind === 'site') {
    return state.draut.some((entry) => {
      if (entry.kind !== 'domain') return false;
      const entryHost = normalizeHost(entry.value) || String(entry.value || '').toLowerCase();
      return entryHost === normalizedValue;
    });
  }
  return false;
}

function initReportForm() {
  const form = qs('#report-form');
  const valueLabel = qs('#report-value-label');
  const valueInput = /** @type {HTMLInputElement | null} */ (qs('#report-value'));
  const noteInput = /** @type {HTMLTextAreaElement | null} */ (qs('#report-note'));
  const noteCount = qs('#report-note-count');
  const submitBtn = /** @type {HTMLButtonElement | null} */ (qs('#report-submit-btn'));
  if (!form || !valueInput || !submitBtn) return;

  function syncKindUi() {
    const kind = getSelectedKind();
    const cfg = KIND_CONFIG[kind];
    if (valueLabel) valueLabel.textContent = cfg.label;
    valueInput.placeholder = cfg.placeholder;
    if (cfg.pattern) {
      valueInput.setAttribute('pattern', cfg.pattern);
    } else {
      valueInput.removeAttribute('pattern');
    }
    syncSubmitState();
  }

  function syncSubmitState() {
    const kind = getSelectedKind();
    submitBtn.disabled = !validateReportValue(kind, valueInput.value);
  }

  function syncNoteCount() {
    if (!noteInput || !noteCount) return;
    noteCount.textContent = `${noteInput.value.length} / 1000`;
  }

  for (const radio of qsa('input[name="report-kind"]', form)) {
    radio.addEventListener('change', () => {
      setReportStatus('');
      syncKindUi();
    });
  }

  valueInput.addEventListener('input', () => {
    setReportStatus('');
    syncSubmitState();
  });

  if (noteInput) {
    noteInput.addEventListener('input', () => {
      syncNoteCount();
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const kind = getSelectedKind();
    const rawValue = valueInput.value;
    const rawNote = noteInput ? noteInput.value.trim() : '';

    // 1. Secret guard runs first, before any check, storage write, or network call.
    const valueIsSecret = looksLikeSecret(rawValue);
    const noteIsSecret = looksLikeSecret(rawNote);
    if (valueIsSecret || noteIsSecret) {
      if (valueIsSecret) valueInput.value = '';
      if (noteIsSecret && noteInput) noteInput.value = '';
      syncNoteCount();
      syncSubmitState();
      setReportStatus(SECRET_BLOCK_MESSAGE);
      return;
    }

    if (!validateReportValue(kind, rawValue)) {
      syncSubmitState();
      return;
    }

    const normalizedValue = normalizeReportValue(kind, rawValue);

    // 2. Refuse connected own address or existing Draut entry before any request.
    if (
      kind === 'address' &&
      wallet.address &&
      wallet.address.trim().toLowerCase() === normalizedValue
    ) {
      setReportStatus('Refused: that is your own connected wallet address.');
      return;
    }

    if (isAlreadyOnDrautList(kind, normalizedValue)) {
      setReportStatus(
        kind === 'address'
          ? 'Refused: that address is already on the Draut list.'
          : 'Refused: that site is already on the Draut list.'
      );
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending...';
    setReportStatus('');

    // 3. Send via Neon only if neonEnabled is true, with required Prefer: return=minimal.
    let sent = false;
    if (neonEnabled) {
      const res = await dbInsert(
        'reports',
        { kind, value: normalizedValue, note: rawNote },
        { Prefer: 'return=minimal' }
      );
      sent = Boolean(res && res.ok);
    }

    // 4. Show exact outcome; save locally on failure or when Neon is off.
    if (sent) {
      valueInput.value = '';
      if (noteInput) noteInput.value = '';
      syncNoteCount();
      setReportStatus('Report sent.');
    } else {
      const existing = readLocalReports();
      existing.unshift({
        id: makeReportId(),
        kind,
        value: normalizedValue,
        note: rawNote,
        createdAt: new Date().toISOString(),
      });
      writeLocalReports(existing);
      renderLocalReports();
      valueInput.value = '';
      if (noteInput) noteInput.value = '';
      syncNoteCount();
      setReportStatus(SAVED_LOCAL_MESSAGE);
    }

    submitBtn.textContent = 'Send the report';
    syncSubmitState();
  });

  syncKindUi();
  syncNoteCount();
  renderLocalReports();
}

function initThreatsPage() {
  const searchInput = /** @type {HTMLInputElement | null} */ (qs('#threats-search'));
  const loadMoreBtn = qs('#threats-load-more');
  const downloadBtn = qs('#download-draut-btn');

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        state.query = searchInput.value;
        state.visibleLimit = PAGE_SIZE;
        renderTable();
      }, DEBOUNCE_MS);
    });
  }

  if (loadMoreBtn) {
    loadMoreBtn.addEventListener('click', () => {
      state.visibleLimit += PAGE_SIZE;
      renderTable();
    });
  }

  if (downloadBtn) {
    downloadBtn.addEventListener('click', handleDownloadJson);
  }

  initReportForm();
  // Quietly resolve anon token in the background so neonEnabled is ready before submit.
  getAnonToken();
  loadLists();
  loadRegistryProof();
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  initThreatsPage();
}
