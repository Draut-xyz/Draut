/**
 * Draut token approvals scanner & revoker for Robinhood Chain (4663).
 *
 * Rules:
 * - BigInt only for all block numbers and allowance amounts.
 * - Never auto-sends; every Revoke goes through requireChain() and confirmSend().
 * - Never revokes more than one approval at a time.
 * - Uses only the nine declared CSS tokens (reuses verdict-tag-* styles from css/pages.css).
 * - Public addresses only in localStorage ("draut.spenders") for manual fallback mode.
 */

import { qs, qsa, el, copyButton, logoMark } from './ui.js';
import {
  wallet,
  openConnectPanel,
  getProvider,
  requireChain,
  confirmSend,
  rpc,
  humanizeError,
} from './wallet.js';
import { blockNumber, addressKind, tokenInfo, allowance } from './chain.js';
import { checkAddress } from './threats.js';

export const TOPIC_APPROVAL =
  '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
export const SEL_APPROVE = '0x095ea7b3';

export const WINDOW_SIZE = 50_000n;
export const MAX_WINDOWS = 10;

const MAX_UINT256 = (1n << 256n) - 1n;
// Within 1% of 2^256 - 1
const UNLIMITED_THRESHOLD = (MAX_UINT256 * 99n) / 100n;
const LARGE_UNKNOWN_DECIMALS = 10n ** 24n;
const LARGE_WHOLE_TOKENS = 1_000_000n;
const MAX_UINT160 = (1n << 160n) - 1n;
const PERMIT2_UNLIMITED_THRESHOLD = (MAX_UINT160 * 99n) / 100n;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const SEEN_SPENDERS_KEY = 'draut.spenders';
const RECEIPT_POLL_MS = 2_000;
const RECEIPT_MAX_ATTEMPTS = 30;

/* ============================================================
 * Pure helpers (BigInt maths, ABI encoding, risk & sorting)
 * ============================================================ */

export function padAddressTopic(address) {
  const addr = String(address || '').trim().toLowerCase();
  if (!ADDRESS_RE.test(addr)) return '';
  return `0x${addr.slice(2).padStart(64, '0')}`;
}

export function topicToAddress(topic) {
  if (typeof topic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return '';
  return `0x${topic.slice(26, 66).toLowerCase()}`;
}

export function encodeApproveZero(spender) {
  const addr = String(spender || '').trim().toLowerCase();
  if (!ADDRESS_RE.test(addr)) return '';
  return `${SEL_APPROVE}${addr.slice(2).padStart(64, '0')}${'0'.repeat(64)}`;
}

export function formatBigIntGrouped(value) {
  return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function isUnlimitedAllowance(amount) {
  return typeof amount === 'bigint' && amount >= UNLIMITED_THRESHOLD;
}

export function formatAllowance(amount, decimals) {
  if (typeof amount !== 'bigint' || amount < 0n) return 'Unknown';
  if (isUnlimitedAllowance(amount)) return 'Unlimited';
  if (amount === 0n) return '0';

  if (typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36) {
    if (decimals === 0) return formatBigIntGrouped(amount);
    const base = 10n ** BigInt(decimals);
    const whole = amount / base;
    const frac = amount % base;
    if (frac === 0n) return formatBigIntGrouped(whole);
    const fracRaw = frac.toString().padStart(decimals, '0').replace(/0+$/, '');
    const fracShown = fracRaw.length > 6 ? `${fracRaw.slice(0, 6)}…` : fracRaw;
    return `${formatBigIntGrouped(whole)}.${fracShown}`;
  }

  return `${formatBigIntGrouped(amount)} base units`;
}

/**
 * Classify risk level strictly as 'block' | 'warn' | 'low'.
 * @param {{ amount: bigint, decimals: number | null, threatListed: boolean }} input
 * @returns {{ level: 'block' | 'warn' | 'low', label: string, reason: string, rank: number }}
 */
export function classifyRisk({ amount, decimals, threatListed }) {
  if (threatListed) {
    return {
      level: 'block',
      label: 'Block',
      reason: 'Spender appears on a threat list',
      rank: 0,
    };
  }
  if (isUnlimitedAllowance(amount)) {
    return {
      level: 'block',
      label: 'Block',
      reason: 'Unlimited allowance',
      rank: 0,
    };
  }

  let isFarAbovePlausible = amount >= PERMIT2_UNLIMITED_THRESHOLD;
  if (!isFarAbovePlausible) {
    if (typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36) {
      isFarAbovePlausible = amount >= LARGE_WHOLE_TOKENS * 10n ** BigInt(decimals);
    } else {
      isFarAbovePlausible = amount >= LARGE_UNKNOWN_DECIMALS;
    }
  }

  if (isFarAbovePlausible) {
    return {
      level: 'warn',
      label: 'Warn',
      reason: 'Very large allowance',
      rank: 1,
    };
  }

  return {
    level: 'low',
    label: 'Allow',
    reason: 'Limited allowance',
    rank: 2,
  };
}

export function sortApprovalRows(rows) {
  return [...rows].sort((a, b) => {
    const rankDiff = a.risk.rank - b.risk.rank;
    if (rankDiff !== 0) return rankDiff;
    const symA = String(a.tokenSymbol || a.tokenName || a.token).toLowerCase();
    const symB = String(b.tokenSymbol || b.tokenName || b.token).toLowerCase();
    if (symA !== symB) return symA < symB ? -1 : 1;
    if (a.allowance === b.allowance) return 0;
    return a.allowance > b.allowance ? -1 : 1;
  });
}

export function parseManualLines(text) {
  const tokens = [];
  const pairs = [];
  const invalid = [];
  const seenTokens = new Set();
  const seenPairs = new Set();

  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const parts = line.split(/[\s,;]+/).filter(Boolean);
    if (parts.length === 1 && ADDRESS_RE.test(parts[0])) {
      const token = parts[0].toLowerCase();
      if (!seenTokens.has(token)) {
        seenTokens.add(token);
        tokens.push(token);
      }
      continue;
    }
    if (parts.length === 2 && ADDRESS_RE.test(parts[0]) && ADDRESS_RE.test(parts[1])) {
      const token = parts[0].toLowerCase();
      const spender = parts[1].toLowerCase();
      const key = `${token}:${spender}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        pairs.push({ token, spender });
      }
      continue;
    }
    invalid.push(line);
  }

  return { tokens, pairs, invalid };
}

function formatKindLabel(kindInfo) {
  if (!kindInfo || kindInfo.type === 'unknown') return 'Unknown address type';
  if (kindInfo.delegated) return 'Plain wallet (delegated code)';
  if (kindInfo.type === 'contract') return 'Contract';
  return 'Plain wallet';
}

/* ============================================================
 * Seen spenders store (public addresses only)
 * ============================================================ */

function readSeenSpenders() {
  const out = new Set();
  try {
    if (typeof window === 'undefined' || !window.localStorage) return out;
    const raw = window.localStorage.getItem(SEEN_SPENDERS_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && ADDRESS_RE.test(item.trim())) {
          out.add(item.trim().toLowerCase());
        }
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return out;
}

function saveSeenSpenders(set) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SEEN_SPENDERS_KEY, JSON.stringify(Array.from(set).slice(0, 200)));
  } catch {
    // Ignore storage write errors.
  }
}

/* ============================================================
 * DOM wiring & state (runs only in browser on approvals.html)
 * ============================================================ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function riskChipClass(level) {
  if (level === 'block') return 'verdict-tag verdict-tag-block';
  if (level === 'warn') return 'verdict-tag verdict-tag-warn';
  return 'verdict-tag verdict-tag-allow';
}

function initPage() {
  if (typeof document === 'undefined' || !qs('#approvals-root')) return;

  // Render inline SVG logo marks.
  for (const slot of qsa('[data-logo-mark]')) {
    const size = Number(slot.getAttribute('data-logo-mark')) || 22;
    slot.replaceChildren(logoMark(size));
  }

  // Mobile navigation drawer.
  const toggle = qs('[data-menu-toggle]');
  const drawer = qs('[data-mobile-menu]');

  function setMenuOpen(open) {
    if (!toggle || !drawer) return;
    toggle.setAttribute('aria-expanded', String(open));
    drawer.classList.toggle('is-open', open);
  }

  if (toggle && drawer) {
    toggle.addEventListener('click', () => {
      const isOpen = toggle.getAttribute('aria-expanded') === 'true';
      setMenuOpen(!isOpen);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
        setMenuOpen(false);
        toggle.focus();
      }
    });
    window.addEventListener('resize', () => {
      if (window.innerWidth >= 760) setMenuOpen(false);
    });
  }

  // Header [data-connect-wallet] buttons (picker, connected menu, disconnect) are owned by js/wallet.js.

  const root = /** @type {HTMLElement} */ (qs('#approvals-root'));

  let activeAddress = null;
  let scanId = 0;
  let revokingKey = null;
  let rows = [];
  let seenSpenders = readSeenSpenders();

  const state = {
    mode: 'disconnected', // disconnected | scanning | results | empty | error | manual
    progressText: '',
    partialWarning: '',
    manualReason: '',
    manualError: '',
    errorMessage: '',
    isManualChecking: false,
  };

  function rowKey(row) {
    return `${row.token}:${row.spender}`;
  }

  async function enrichPairs(owner, pairList, currentScanId) {
    const tokenCache = new Map();
    const kindCache = new Map();
    const threatCache = new Map();

    const activeRows = [];
    for (const pair of pairList) {
      if (currentScanId !== scanId) return null;

      seenSpenders.add(pair.spender);

      const currentAllowance = await allowance(pair.token, owner, pair.spender);
      if (currentScanId !== scanId) return null;
      if (currentAllowance === null || currentAllowance === 0n) continue;

      if (!tokenCache.has(pair.token)) {
        tokenCache.set(pair.token, await tokenInfo(pair.token));
      }
      if (!kindCache.has(pair.spender)) {
        kindCache.set(pair.spender, await addressKind(pair.spender));
      }
      if (!threatCache.has(pair.spender)) {
        const res = await checkAddress(pair.spender);
        threatCache.set(pair.spender, res && res.status === 'listed');
      }
      if (currentScanId !== scanId) return null;

      const info = tokenCache.get(pair.token) || { name: null, symbol: null, decimals: null };
      const kindInfo = kindCache.get(pair.spender) || {
        type: 'unknown',
        delegated: false,
        delegateTo: null,
      };
      const threatListed = Boolean(threatCache.get(pair.spender));
      const risk = classifyRisk({
        amount: currentAllowance,
        decimals: info.decimals,
        threatListed,
      });

      activeRows.push({
        token: pair.token,
        tokenName: info.name,
        tokenSymbol: info.symbol,
        decimals: info.decimals,
        spender: pair.spender,
        spenderKind: kindInfo,
        threatListed,
        allowance: currentAllowance,
        risk,
        status: 'active', // active | revoking | waiting | revoked
        rowError: '',
      });
    }

    saveSeenSpenders(seenSpenders);
    return sortApprovalRows(activeRows);
  }

  async function runScan(owner) {
    const myScanId = ++scanId;
    rows = [];
    state.mode = 'scanning';
    state.progressText = 'Reading the latest block number…';
    state.partialWarning = '';
    state.manualReason = '';
    state.manualError = '';
    state.errorMessage = '';
    render();

    const latest = await blockNumber();
    if (myScanId !== scanId) return;

    if (latest === null) {
      state.mode = 'error';
      state.errorMessage = "Could not read the chain's history right now.";
      render();
      return;
    }

    const ownerTopic = padAddressTopic(owner);
    const pairMap = new Map();
    let scannedBlocks = 0n;
    let firstWindowFailed = false;
    let stoppedEarlyMsg = '';

    for (let w = 0; w < MAX_WINDOWS; w += 1) {
      if (myScanId !== scanId) return;

      const toBlock = latest - BigInt(w) * WINDOW_SIZE;
      if (toBlock < 0n) break;
      const fromBlockRaw = toBlock - WINDOW_SIZE + 1n;
      const fromBlock = fromBlockRaw >= 0n ? fromBlockRaw : 0n;

      const res = await rpc('eth_getLogs', [
        {
          fromBlock: `0x${fromBlock.toString(16)}`,
          toBlock: `0x${toBlock.toString(16)}`,
          topics: [TOPIC_APPROVAL, ownerTopic],
        },
      ]);
      if (myScanId !== scanId) return;

      if (res.error) {
        if (w === 0) {
          firstWindowFailed = true;
        } else {
          stoppedEarlyMsg = `Stopped scanning early after ${formatBigIntGrouped(scannedBlocks)} blocks because the node declined an older log window. Results below cover only the scanned range.`;
        }
        break;
      }

      const logs = Array.isArray(res.result) ? res.result : [];
      for (const log of logs) {
        if (!log || typeof log !== 'object') continue;
        const token = typeof log.address === 'string' ? log.address.trim().toLowerCase() : '';
        const topics = Array.isArray(log.topics) ? log.topics : [];
        const spender = topicToAddress(topics[2]);
        if (!ADDRESS_RE.test(token) || !ADDRESS_RE.test(spender)) continue;
        const key = `${token}:${spender}`;
        if (!pairMap.has(key)) {
          pairMap.set(key, { token, spender });
        }
        seenSpenders.add(spender);
      }

      scannedBlocks += toBlock - fromBlock + 1n;
      state.progressText = `Scanned ${formatBigIntGrouped(scannedBlocks)} blocks`;
      renderProgressOnly();

      if (fromBlock === 0n) break;
    }

    saveSeenSpenders(seenSpenders);

    if (firstWindowFailed) {
      state.mode = 'manual';
      state.manualReason =
        'This RPC node refused log history queries, so Draut switched to manual token checking.';
      state.manualError = '';
      render();
      return;
    }

    if (pairMap.size === 0) {
      state.partialWarning = stoppedEarlyMsg;
      state.mode = 'empty';
      render();
      return;
    }

    state.progressText = `Scanned ${formatBigIntGrouped(scannedBlocks)} blocks · Checking current allowances…`;
    renderProgressOnly();

    const enriched = await enrichPairs(owner, Array.from(pairMap.values()), myScanId);
    if (enriched === null || myScanId !== scanId) return;

    state.partialWarning = stoppedEarlyMsg;
    rows = enriched;
    state.mode = rows.length > 0 ? 'results' : 'empty';
    render();
  }

  async function runManualCheck(rawText) {
    if (!activeAddress || state.isManualChecking) return;

    const { tokens, pairs: directPairs, invalid } = parseManualLines(rawText);
    if (invalid.length > 0) {
      state.manualError = `Unrecognized line: "${invalid[0]}". Enter one token contract address per line.`;
      render();
      return;
    }

    if (tokens.length === 0 && directPairs.length === 0) {
      state.manualError = 'Paste at least one token contract address to check.';
      render();
      return;
    }

    const pairMap = new Map();
    for (const pair of directPairs) {
      pairMap.set(`${pair.token}:${pair.spender}`, pair);
    }

    const spenderList = Array.from(seenSpenders);
    if (tokens.length > 0 && spenderList.length === 0 && directPairs.length === 0) {
      state.manualError =
        'No spenders have been seen yet on this device. Paste a token and spender address on the same line (separated by a space), or retry history scanning when the node allows log queries.';
      render();
      return;
    }

    for (const token of tokens) {
      for (const spender of spenderList) {
        pairMap.set(`${token}:${spender}`, { token, spender });
      }
    }

    const myScanId = ++scanId;
    state.isManualChecking = true;
    state.manualError = '';
    render();

    const enriched = await enrichPairs(activeAddress, Array.from(pairMap.values()), myScanId);
    if (enriched === null || myScanId !== scanId) return;

    state.isManualChecking = false;
    rows = enriched;
    if (rows.length > 0) {
      state.mode = 'results';
    } else {
      state.manualError =
        'Nothing has permission to move those tokens for the spenders checked.';
    }
    render();
  }

  async function pollReceipt(txHash) {
    for (let i = 0; i < RECEIPT_MAX_ATTEMPTS; i += 1) {
      await sleep(RECEIPT_POLL_MS);
      const res = await rpc('eth_getTransactionReceipt', [txHash]);
      if (!res.error && res.result && typeof res.result === 'object') {
        const status = String(res.result.status || '').toLowerCase();
        if (status === '0x1') return { ok: true };
        if (status === '0x0') return { ok: false, error: 'The revoke transaction reverted on chain.' };
      }
    }
    return {
      ok: false,
      error: 'The transaction was sent, but confirmation is taking too long. Refresh to check the allowance.',
    };
  }

  async function handleRevoke(row) {
    if (!getProvider() || !wallet.address || revokingKey !== null || row.status === 'revoked') {
      return;
    }

    const key = rowKey(row);
    row.rowError = '';
    revokingKey = key;
    row.status = 'revoking';
    render();

    try {
      const onChain = await requireChain();
      if (!onChain) {
        row.status = 'active';
        row.rowError = 'Switch to Robinhood Chain (4663) before revoking this permission.';
        return;
      }

      const data = encodeApproveZero(row.spender);
      if (!data) {
        row.status = 'active';
        row.rowError = 'Could not encode the revoke transaction for this spender.';
        return;
      }

      const confirmed = await confirmSend({
        to: row.token,
        valueWei: 0n,
        data,
        summary: `Sets this permission to zero for spender ${row.spender}.`,
      });
      if (!confirmed) {
        row.status = 'active';
        row.rowError = 'Revoke cancelled before anything was sent.';
        return;
      }

      let txHash;
      try {
        const provider = getProvider();
        if (!provider) throw Object.assign(new Error('disconnected'), { code: 4900 });
        txHash = await provider.request({
          method: 'eth_sendTransaction',
          params: [
            {
              from: wallet.address,
              to: row.token,
              value: '0x0',
              data,
            },
          ],
        });
      } catch (err) {
        row.status = 'active';
        row.rowError = humanizeError(err);
        return;
      }

      if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        row.status = 'active';
        row.rowError = 'The wallet did not return a readable transaction hash.';
        return;
      }

      row.status = 'waiting';
      render();

      const receipt = await pollReceipt(txHash);
      if (!receipt.ok) {
        row.status = 'active';
        row.rowError = receipt.error;
        return;
      }

      const updated = await allowance(row.token, wallet.address, row.spender);
      row.allowance = updated !== null ? updated : 0n;
      row.risk = classifyRisk({
        amount: row.allowance,
        decimals: row.decimals,
        threatListed: row.threatListed,
      });
      row.status = row.allowance === 0n ? 'revoked' : 'active';
      if (row.allowance > 0n) {
        row.rowError = 'The transaction confirmed, but a non-zero allowance is still shown on chain.';
      }
    } finally {
      revokingKey = null;
      render();
    }
  }

  function renderProgressOnly() {
    const prog = qs('#ap-progress');
    if (prog) {
      prog.textContent = state.progressText;
    } else {
      render();
    }
  }

  function buildManualPanel() {
    const textarea = /** @type {HTMLTextAreaElement} */ (
      el('textarea', {
        id: 'ap-manual-input',
        class: 'ap-textarea',
        rows: '5',
        autocomplete: 'off',
        autocapitalize: 'off',
        spellcheck: 'false',
        placeholder: '0x... (one token contract address per line)',
      })
    );

    const submitBtn = /** @type {HTMLButtonElement} */ (
      el('button', {
        type: 'submit',
        class: 'btn-primary',
        disabled: state.isManualChecking,
        text: state.isManualChecking ? 'Checking…' : 'Check allowances',
      })
    );

    const retryScanBtn = el('button', {
      type: 'button',
      class: 'btn-secondary',
      text: 'Retry history scan',
      onClick: () => {
        if (activeAddress) runScan(activeAddress);
      },
    });

    const form = el(
      'form',
      {
        class: 'panel ap-manual-panel',
        novalidate: true,
        onSubmit: (event) => {
          event.preventDefault();
          runManualCheck(textarea.value);
        },
      },
      [
        state.manualReason
          ? el('p', { class: 'ap-notice', role: 'status', text: state.manualReason })
          : null,
        el('label', {
          class: 'ap-label',
          for: 'ap-manual-input',
          text: 'Token contract addresses (one per line)',
        }),
        textarea,
        el('p', {
          class: 'ap-helper',
          text: `Checking against ${seenSpenders.size} seen spender${seenSpenders.size === 1 ? '' : 's'} on this device. You can also put a token and spender address on one line separated by a space.`,
        }),
        state.manualError
          ? el('p', { class: 'ap-notice', role: 'alert', text: state.manualError })
          : null,
        el('div', { class: 'ap-actions' }, [submitBtn, retryScanBtn]),
      ]
    );

    return form;
  }

  function renderTable() {
    const tbody = el('tbody');
    const anyRevoking = revokingKey !== null;

    for (const row of rows) {
      const tokenTitle = row.tokenSymbol
        ? row.tokenName && row.tokenName !== row.tokenSymbol
          ? `${row.tokenSymbol} — ${row.tokenName}`
          : row.tokenSymbol
        : row.tokenName || 'Unknown token';

      const spenderKindText = formatKindLabel(row.spenderKind);
      const allowanceDisplay =
        row.status === 'revoked' ? '0' : formatAllowance(row.allowance, row.decimals);

      let actionNode;
      if (row.status === 'revoked') {
        actionNode = el('span', { class: 'ap-revoked-label', text: 'Revoked' });
      } else {
        const isThis = row.status === 'revoking' || row.status === 'waiting';
        const btnText =
          row.status === 'waiting'
            ? 'Confirming…'
            : row.status === 'revoking'
              ? 'Check wallet…'
              : 'Revoke';
        actionNode = el('button', {
          type: 'button',
          class: 'btn-secondary btn-compact ap-revoke-btn',
          disabled: anyRevoking,
          text: isThis ? btnText : 'Revoke',
          onClick: () => handleRevoke(row),
        });
      }

      const riskChip =
        row.status === 'revoked'
          ? el('span', { class: 'verdict-tag verdict-tag-allow', text: 'Revoked' })
          : el('span', {
              class: riskChipClass(row.risk.level),
              title: row.risk.reason,
              text: row.risk.label,
            });

      const riskCellContent = [riskChip];
      if (row.status !== 'revoked' && row.risk.reason) {
        riskCellContent.push(el('span', { class: 'ap-risk-reason', text: row.risk.reason }));
      }

      const actionCellContent = [actionNode];
      if (row.rowError) {
        actionCellContent.push(
          el('p', { class: 'ap-row-error', role: 'alert', text: row.rowError })
        );
      }

      const tr = el('tr', { class: row.status === 'revoked' ? 'ap-row-revoked' : '' }, [
        el('td', { 'data-label': 'Token' }, [
          el('div', { class: 'ap-token-cell' }, [
            el('span', { class: 'ap-token-name', text: tokenTitle }),
            el('span', { class: 'ap-mono-addr', text: row.token }),
          ]),
        ]),
        el('td', { 'data-label': 'Spender' }, [
          el('div', { class: 'ap-spender-cell' }, [
            el('div', { class: 'ap-spender-row' }, [
              el('span', { class: 'ap-mono-addr', text: row.spender }),
              copyButton(row.spender, 'Copy'),
            ]),
            el('span', { class: 'ap-spender-kind', text: spenderKindText }),
          ]),
        ]),
        el('td', { 'data-label': 'Allowance' }, [
          el('span', { class: 'ap-allowance', text: allowanceDisplay }),
        ]),
        el('td', { 'data-label': 'Risk' }, [
          el('div', { class: 'ap-risk-cell' }, riskCellContent),
        ]),
        el('td', { 'data-label': 'Action' }, [
          el('div', { class: 'ap-action-cell' }, actionCellContent),
        ]),
      ]);

      tbody.appendChild(tr);
    }

    const table = el('table', { class: 'ap-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { scope: 'col', text: 'Token' }),
          el('th', { scope: 'col', text: 'Spender' }),
          el('th', { scope: 'col', text: 'Allowance' }),
          el('th', { scope: 'col', text: 'Risk' }),
          el('th', { scope: 'col', text: 'Action' }),
        ]),
      ]),
      tbody,
    ]);

    return el('div', { class: 'ap-table-wrap' }, [table]);
  }

  function render() {
    if (state.mode === 'disconnected') {
      root.replaceChildren(
        el('section', { class: 'panel ap-empty-panel' }, [
          el('p', {
            class: 'ap-empty-copy',
            text: 'Connect your wallet to scan for active ERC-20 token approvals on Robinhood Chain. Draut only reads public chain history and never asks for a seed phrase or private key.',
          }),
          el('button', {
            type: 'button',
            class: 'btn-primary',
            text: 'Connect wallet',
            onClick: () => openConnectPanel(),
          }),
        ])
      );
      return;
    }

    if (state.mode === 'scanning') {
      root.replaceChildren(
        el('section', { class: 'panel ap-status-panel', role: 'status', 'aria-live': 'polite' }, [
          el('p', { class: 'ap-label', text: 'Scanning approvals' }),
          el('p', { id: 'ap-progress', class: 'ap-progress-text', text: state.progressText }),
        ])
      );
      return;
    }

    if (state.mode === 'error') {
      root.replaceChildren(
        el('section', { class: 'panel ap-empty-panel', role: 'alert' }, [
          el('p', { class: 'ap-empty-copy', text: state.errorMessage }),
          el('button', {
            type: 'button',
            class: 'btn-primary',
            text: 'Retry',
            onClick: () => {
              if (activeAddress) runScan(activeAddress);
            },
          }),
        ])
      );
      return;
    }

    if (state.mode === 'manual') {
      root.replaceChildren(buildManualPanel());
      return;
    }

    if (state.mode === 'empty') {
      const nodes = [];
      if (state.partialWarning) {
        nodes.push(el('p', { class: 'ap-notice', role: 'status', text: state.partialWarning }));
      }
      nodes.push(
        el('section', { class: 'panel ap-empty-panel' }, [
          el('p', {
            class: 'ap-empty-copy',
            text: 'Nothing has permission to move your tokens on this chain.',
          }),
          el('button', {
            type: 'button',
            class: 'btn-secondary',
            text: 'Scan again',
            onClick: () => {
              if (activeAddress) runScan(activeAddress);
            },
          }),
        ])
      );
      root.replaceChildren(...nodes);
      return;
    }

    // state.mode === 'results'
    const nodes = [];
    if (state.partialWarning) {
      nodes.push(el('p', { class: 'ap-notice', role: 'status', text: state.partialWarning }));
    }
    if (state.manualReason) {
      nodes.push(el('p', { class: 'ap-notice', role: 'status', text: state.manualReason }));
    }

    nodes.push(
      el('div', { class: 'ap-results-bar' }, [
        el('p', {
          class: 'ap-count',
          text: `${rows.length} permission${rows.length === 1 ? '' : 's'} shown`,
        }),
        el('button', {
          type: 'button',
          class: 'btn-secondary btn-compact',
          disabled: revokingKey !== null,
          text: 'Rescan',
          onClick: () => {
            if (activeAddress) runScan(activeAddress);
          },
        }),
      ]),
      renderTable()
    );

    if (state.manualReason) {
      nodes.push(buildManualPanel());
    }

    root.replaceChildren(...nodes);
  }

  function handleWalletState(snap) {
    const next = snap && snap.address ? String(snap.address) : null;

    if (next !== activeAddress) {
      activeAddress = next;
      revokingKey = null;
      if (!activeAddress) {
        scanId += 1;
        rows = [];
        state.mode = 'disconnected';
        state.progressText = '';
        state.partialWarning = '';
        state.manualReason = '';
        state.manualError = '';
        state.errorMessage = '';
        render();
      } else {
        runScan(activeAddress);
      }
    }
  }

  wallet.subscribe(handleWalletState);
  activeAddress = wallet.address ? String(wallet.address) : null;
  if (activeAddress) {
    runScan(activeAddress);
  } else {
    state.mode = 'disconnected';
    render();
  }
}

if (typeof document !== 'undefined') {
  initPage();
}
