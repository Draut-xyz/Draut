/**
 * Draut check page logic.
 *
 * Security & privacy invariants:
 * 1. Secret guard runs FIRST before any parsing, sessionStorage/localStorage write, or RPC call.
 * 2. Nothing pasted leaves the browser except:
 *    - an address being checked (eth_getCode)
 *    - a token contract address (eth_call name()/symbol())
 *    Full URLs, calldata, and signature JSON never leave the browser.
 * 3. BigInt only for all token and ETH amount calculations.
 * 4. Every failure shows a plain human sentence — never a raw RPC error.
 */

import { qs, qsa, el, copyButton, short, toast } from './ui.js';
import {
  CHAIN_ID,
  CHAIN_NAME,
  rpc,
  toBigIntAmount,
  formatWeiToEth,
  formatBigIntGrouped,
  decodeTypedDataForReview,
} from './wallet.js';
import { renderVerdictBadge, getVerdictClasses, computeVerdict } from './verdict.js';

export const PENDING_KEY = 'draut.pending';
export const HISTORY_KEY = 'draut.history';
const MAX_HISTORY = 10;

export const SECRET_BLOCK_MESSAGE =
  'This looks like a secret. Never paste a seed phrase or a private key anywhere, including here. Anyone who asks for it is stealing from you.';

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT160 = (1n << 160n) - 1n;

const ERC20_NAME_SELECTOR = '0x06fdde03';
const ERC20_SYMBOL_SELECTOR = '0x95d89b41';

export const SAMPLES = Object.freeze({
  'unlimited-approval': JSON.stringify(
    {
      chainId: 4663,
      to: '0x2d00000000000000000000000000000000000001',
      value: '0x0',
      data:
        '0x095ea7b3' +
        '0000000000000000000000009f0000000000000000000000000000000000dead' +
        'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    },
    null,
    2
  ),
  'permit2-signature': JSON.stringify(
    {
      domain: {
        name: 'Permit2',
        chainId: 4663,
        verifyingContract: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      },
      primaryType: 'PermitSingle',
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        PermitDetails: [
          { name: 'token', type: 'address' },
          { name: 'amount', type: 'uint160' },
          { name: 'expiration', type: 'uint48' },
          { name: 'nonce', type: 'uint48' },
        ],
        PermitSingle: [
          { name: 'details', type: 'PermitDetails' },
          { name: 'spender', type: 'address' },
          { name: 'sigDeadline', type: 'uint256' },
        ],
      },
      message: {
        details: {
          token: '0x2d00000000000000000000000000000000000001',
          amount: '1461501637330902918203684832716283019655932542975',
          expiration: '2000000000',
          nonce: '0',
        },
        spender: '0x9f0000000000000000000000000000000000dead',
        sigDeadline: '2000000000',
      },
    },
    null,
    2
  ),
  'punycode-link': 'https://xn--rbinhood-dza.example/claim?ref=airdrop',
  'ordinary-payment': JSON.stringify(
    {
      chainId: 4663,
      to: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
      value: '0x00b1a2bc2ec50000',
      data: '0x',
    },
    null,
    2
  ),
});

/* ============================================================
 * Pure secret guard, classifier, and calldata/ABI decoders
 * ============================================================ */

/**
 * Secret guard — MUST run before any parsing, storage, or network request.
 * Detects:
 * - 12 or 24 lowercase alphabetic words separated by single spaces
 * - 64 hex characters, with or without a 0x prefix
 * @param {string} raw
 * @returns {boolean}
 */
export function looksLikeSecret(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  // 64 hex chars with or without 0x prefix.
  const noPrefix = /^0x/i.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]{64}$/.test(noPrefix)) {
    return true;
  }

  // 12 or 24 lowercase words separated by single spaces.
  if (/^[a-z]+( [a-z]+){11}$/.test(trimmed) || /^[a-z]+( [a-z]+){23}$/.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * Classify pasted text into one of the supported request kinds.
 * Never guesses when input does not clearly match a supported shape.
 * @param {string} raw
 * @returns {{ kind: string, label: string, parsed?: any, hostname?: string }}
 */
export function detectInputKind(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { kind: 'empty', label: 'Empty input' };

  if (/^0x[0-9a-fA-F]{40}$/.test(text)) {
    return { kind: 'address', label: '0x address' };
  }

  if (/^0x[0-9a-fA-F]{64}$/.test(text)) {
    return { kind: 'tx-hash', label: 'Transaction hash' };
  }

  // JSON object checks (eth_sendTransaction vs EIP-712 typed data).
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const hasTypedFields =
          (obj.domain && typeof obj.domain === 'object' && obj.message && typeof obj.message === 'object') ||
          (typeof obj.primaryType === 'string' && obj.types && typeof obj.types === 'object');
        if (hasTypedFields) {
          return { kind: 'typed-data', label: 'EIP-712 typed data', parsed: obj };
        }

        // Support wrapped RPC call shape { method: 'eth_sendTransaction', params: [tx] }
        const txCandidate =
          obj.method === 'eth_sendTransaction' && Array.isArray(obj.params) && obj.params[0]
            ? obj.params[0]
            : obj;

        if (txCandidate && typeof txCandidate === 'object' && !Array.isArray(txCandidate)) {
          const keys = Object.keys(txCandidate);
          const hasTxKey = keys.some((k) =>
            ['to', 'from', 'data', 'input', 'value', 'gas', 'gasLimit', 'nonce'].includes(k)
          );
          if (hasTxKey) {
            return { kind: 'tx-json', label: 'eth_sendTransaction payload', parsed: txCandidate };
          }
        }
      }
    } catch {
      // Fall through cleanly — do not guess.
    }
    return { kind: 'unknown', label: 'Unrecognized input' };
  }

  // Full URL (http/https).
  if (/^https?:\/\/\S+$/i.test(text)) {
    try {
      const url = new URL(text);
      if (url.hostname) {
        return { kind: 'url', label: 'URL', parsed: url, hostname: url.hostname.toLowerCase() };
      }
    } catch {
      return { kind: 'unknown', label: 'Unrecognized input' };
    }
  }

  // Bare hostname (single token with at least one dot, valid DNS label characters).
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(text) && !text.includes('..') && text.length <= 253) {
    return { kind: 'hostname', label: 'Bare hostname', hostname: text.toLowerCase() };
  }

  return { kind: 'unknown', label: 'Unrecognized input' };
}

/**
 * Extract a 20-byte address from a 32-byte ABI word.
 * @param {string} wordHex
 * @returns {string}
 */
function abiWordToAddress(wordHex) {
  if (!wordHex || wordHex.length < 64) return '';
  return `0x${wordHex.slice(24, 64)}`;
}

/**
 * Extract a BigInt uint256 from a 32-byte ABI word.
 * @param {string} wordHex
 * @returns {bigint | null}
 */
function abiWordToUint(wordHex) {
  if (!wordHex || wordHex.length < 64 || !/^[0-9a-fA-F]{64}$/.test(wordHex.slice(0, 64))) {
    return null;
  }
  return BigInt(`0x${wordHex.slice(0, 64)}`);
}

/**
 * Decode an ABI-encoded string or bytes32 hex result from eth_call.
 * Returns empty string if unreadable.
 * @param {unknown} hex
 * @returns {string}
 */
export function decodeAbiString(hex) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex)) return '';
  const body = hex.slice(2);
  if (body.length === 0) return '';

  const decoder = new TextDecoder('utf-8', { fatal: false });

  try {
    // Dynamic ABI string: offset (32B) + length (32B) + data
    if (body.length >= 128) {
      const offsetBig = abiWordToUint(body.slice(0, 64));
      if (offsetBig === 32n) {
        const lenBig = abiWordToUint(body.slice(64, 128));
        if (lenBig !== null && lenBig >= 0n && lenBig <= 256n) {
          const byteLen = Number(lenBig);
          const strHex = body.slice(128, 128 + byteLen * 2);
          if (strHex.length === byteLen * 2) {
            const bytes = new Uint8Array(byteLen);
            for (let i = 0; i < byteLen; i++) {
              bytes[i] = parseInt(strHex.slice(i * 2, i * 2 + 2), 16);
            }
            return decoder.decode(bytes).replace(/\0/g, '').trim();
          }
        }
      }
    }

    // Legacy fixed bytes32 string fallback
    if (body.length === 64) {
      const bytes = [];
      for (let i = 0; i < 64; i += 2) {
        const b = parseInt(body.slice(i, i + 2), 16);
        if (b === 0) break;
        bytes.push(b);
      }
      return decoder.decode(new Uint8Array(bytes)).trim();
    }
  } catch {
    return '';
  }

  return '';
}

/**
 * Decode common transaction calldata locally using BigInt only.
 * @param {string} rawData
 */
export function decodeCalldata(rawData) {
  const data = typeof rawData === 'string' ? rawData.trim() : '';
  if (!data || data === '0x' || data === '0X') {
    return {
      isEmpty: true,
      selector: '',
      fnName: 'Native ETH transfer',
      meaning: 'Sends ETH directly from your wallet to the recipient address.',
      spender: '',
      recipient: '',
      amountLabel: '',
      findings: [],
    };
  }

  if (!/^0x[0-9a-fA-F]+$/.test(data) || data.length < 10) {
    return {
      isEmpty: false,
      selector: data.slice(0, 10),
      fnName: 'Unrecognized contract data',
      meaning: 'The calldata is too short or malformed to decode locally.',
      spender: '',
      recipient: '',
      amountLabel: '',
      findings: [{ level: 'WARN', text: 'Calldata could not be decoded cleanly.' }],
    };
  }

  const selector = data.slice(0, 10).toLowerCase();
  const args = data.slice(10);
  const word = (i) => args.slice(i * 64, (i + 1) * 64);

  // ERC-20 approve(address,uint256)
  if (selector === '0x095ea7b3' && args.length >= 128) {
    const spender = abiWordToAddress(word(0));
    const amount = abiWordToUint(word(1));
    const isUnlimited = amount !== null && amount >= MAX_UINT256 / 2n;
    const isRevoke = amount === 0n;

    const findings = [];
    if (isUnlimited) {
      findings.push({
        level: 'WARN',
        text: 'Requests an unlimited token approval. The spender could move your full token balance at any time.',
      });
    } else if (!isRevoke) {
      findings.push({
        level: 'WARN',
        text: 'Grants spending permission to another address. Check the spender address carefully.',
      });
    } else {
      findings.push({
        level: 'INFO',
        text: 'Sets the token allowance to 0, removing spending permission for this spender.',
      });
    }

    return {
      isEmpty: false,
      selector,
      fnName: 'approve(address spender, uint256 amount)',
      meaning: isRevoke
        ? 'Removes permission for the spender to move this token.'
        : 'Allows the spender address to move this token from your wallet.',
      spender,
      recipient: '',
      amountLabel: isUnlimited
        ? 'Unlimited (maximum uint256)'
        : amount !== null
          ? `${formatBigIntGrouped(amount)} base units`
          : 'Unknown amount',
      findings,
    };
  }

  // setApprovalForAll(address,bool)
  if (selector === '0xa22cb465' && args.length >= 128) {
    const operator = abiWordToAddress(word(0));
    const flag = abiWordToUint(word(1));
    const granting = flag !== null && flag !== 0n;

    return {
      isEmpty: false,
      selector,
      fnName: 'setApprovalForAll(address operator, bool approved)',
      meaning: granting
        ? 'Grants an operator permission to transfer every NFT in this collection.'
        : 'Revokes operator permission for this NFT collection.',
      spender: operator,
      recipient: '',
      amountLabel: granting ? 'All items in collection' : '0 (revoked)',
      findings: granting
        ? [
            {
              level: 'WARN',
              text: 'Grants blanket access to move all items in this NFT collection.',
            },
          ]
        : [
            {
              level: 'INFO',
              text: 'Removes blanket operator access for this NFT collection.',
            },
          ],
    };
  }

  // ERC-20 transfer(address,uint256)
  if (selector === '0xa9059cbb' && args.length >= 128) {
    const recipient = abiWordToAddress(word(0));
    const amount = abiWordToUint(word(1));
    return {
      isEmpty: false,
      selector,
      fnName: 'transfer(address to, uint256 amount)',
      meaning: 'Transfers tokens directly to the recipient address.',
      spender: '',
      recipient,
      amountLabel: amount !== null ? `${formatBigIntGrouped(amount)} base units` : 'Unknown amount',
      findings: [
        {
          level: 'INFO',
          text: 'Moves tokens directly. Verify the full recipient address before signing.',
        },
      ],
    };
  }

  // ERC-20 transferFrom(address,address,uint256)
  if (selector === '0x23b872dd' && args.length >= 192) {
    const from = abiWordToAddress(word(0));
    const to = abiWordToAddress(word(1));
    const amount = abiWordToUint(word(2));
    return {
      isEmpty: false,
      selector,
      fnName: 'transferFrom(address from, address to, uint256 amount)',
      meaning: `Moves tokens from ${short(from)} to the recipient using an existing allowance.`,
      spender: '',
      recipient: to,
      amountLabel: amount !== null ? `${formatBigIntGrouped(amount)} base units` : 'Unknown amount',
      findings: [
        {
          level: 'WARN',
          text: 'Moves tokens using an allowance. Confirm both source and destination.',
        },
      ],
    };
  }

  // EIP-2612 permit
  if (selector === '0xd505accf') {
    const spender = args.length >= 128 ? abiWordToAddress(word(1)) : '';
    const amount = args.length >= 192 ? abiWordToUint(word(2)) : null;
    const isUnlimited = amount !== null && amount >= MAX_UINT256 / 2n;
    return {
      isEmpty: false,
      selector,
      fnName: 'permit(owner, spender, value, deadline, v, r, s)',
      meaning: 'Applies a signed token allowance on-chain.',
      spender,
      recipient: '',
      amountLabel: isUnlimited
        ? 'Unlimited (maximum uint256)'
        : amount !== null
          ? `${formatBigIntGrouped(amount)} base units`
          : 'Unknown amount',
      findings: [
        {
          level: 'WARN',
          text: isUnlimited
            ? 'Applies an unlimited token allowance via permit.'
            : 'Applies a token allowance via permit.',
        },
      ],
    };
  }

  const byteCount = Math.floor(args.length / 2);
  return {
    isEmpty: false,
    selector,
    fnName: `Contract call (${selector})`,
    meaning: `Calls a contract function Draut does not have a built-in decoder for (${byteCount} bytes of arguments).`,
    spender: '',
    recipient: '',
    amountLabel: '',
    findings: [
      {
        level: 'WARN',
        text: 'Unrecognized contract function. Only sign if you expect this exact interaction.',
      },
    ],
  };
}

/**
 * Analyze a bare hostname (and optional URL metadata) locally without sending the full URL anywhere.
 * @param {string} hostname
 * @param {URL | null} [urlObj=null]
 */
export function analyzeHostname(hostname, urlObj = null) {
  const host = String(hostname || '').toLowerCase();
  const labels = host.split('.');
  const findings = [];

  if (labels.some((label) => label.startsWith('xn--'))) {
    findings.push({
      level: 'BLOCK',
      text: 'This hostname uses punycode (xn--), often used to imitate familiar letters with lookalike characters.',
    });
  }

  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
    findings.push({
      level: 'WARN',
      text: 'Links directly to a raw IP address instead of a named domain.',
    });
  }

  const looksLikeRobinhood =
    /r[0o]binh[0o]{2}d|robin[-_.]hood|rbnhood|robindood|r0binhood/i.test(host) &&
    !/(^|\.)robinhood\.com$/i.test(host);
  if (looksLikeRobinhood) {
    findings.push({
      level: 'BLOCK',
      text: 'Hostname resembles a Robinhood lookalike domain.',
    });
  }

  if (urlObj && (urlObj.username || urlObj.password)) {
    findings.push({
      level: 'BLOCK',
      text: 'URL contains embedded credentials (@), a common trick to disguise the real host.',
    });
  }

  if (labels.length >= 4) {
    findings.push({
      level: 'WARN',
      text: 'Hostname uses multiple nested subdomains. Verify the final registered domain carefully.',
    });
  }

  if (urlObj && urlObj.protocol === 'http:') {
    findings.push({
      level: 'WARN',
      text: 'Uses unencrypted http:// rather than https://.',
    });
  }

  return {
    hostname: host,
    findings,
  };
}

/* ============================================================
 * Read-only on-chain lookups (only address or token contract)
 * ============================================================ */

async function lookupAccountType(address) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return { type: '', error: '' };
  const res = await rpc('eth_getCode', [address, 'latest']);
  if (res.error) {
    return { type: 'Could not verify on-chain', error: res.error };
  }
  const code = typeof res.result === 'string' ? res.result : '0x';
  return {
    type: code && code !== '0x' && code !== '0x0' ? 'Contract' : 'Plain wallet',
    error: '',
  };
}

async function lookupTokenMeta(address) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return { name: '', symbol: '' };
  const [nameRes, symbolRes] = await Promise.all([
    rpc('eth_call', [{ to: address, data: ERC20_NAME_SELECTOR }, 'latest']),
    rpc('eth_call', [{ to: address, data: ERC20_SYMBOL_SELECTOR }, 'latest']),
  ]);
  return {
    name: nameRes.error ? '' : decodeAbiString(nameRes.result),
    symbol: symbolRes.error ? '' : decodeAbiString(symbolRes.result),
  };
}

/* ============================================================
 * History storage (localStorage key "draut.history", max 10)
 * ============================================================ */

function readHistory() {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

function saveHistory(entry) {
  if (typeof localStorage === 'undefined') return;
  if (!entry || looksLikeSecret(entry.replay || '')) return;
  try {
    const list = readHistory();
    const next = [entry, ...list].slice(0, MAX_HISTORY);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or privacy-mode errors cleanly.
  }
}

function clearHistoryStorage() {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Ignore errors.
  }
}

function makeShortLabel(detection, raw) {
  if (detection.kind === 'address') return short(raw.trim());
  if (detection.kind === 'url' || detection.kind === 'hostname') return detection.hostname || raw.slice(0, 32);
  if (detection.kind === 'tx-json') {
    const to = detection.parsed && typeof detection.parsed.to === 'string' ? detection.parsed.to : '';
    const decoded = decodeCalldata(detection.parsed?.data || detection.parsed?.input || '');
    return to ? `${decoded.fnName.split('(')[0]} → ${short(to)}` : decoded.fnName.split('(')[0];
  }
  if (detection.kind === 'typed-data') {
    const d = decodeTypedDataForReview(detection.parsed);
    return `${d.primaryType} · ${d.domainName}`;
  }
  return raw.trim().slice(0, 32);
}

function formatTime(iso) {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

/* ============================================================
 * DOM rendering
 * ============================================================ */

function renderDetailRow(label, valueText, opts = {}) {
  if (!valueText) return null;
  const valueNode = el('p', {
    class: opts.mono ? 'chk-detail-mono' : 'chk-detail-text',
    text: valueText,
  });
  const body = opts.copyText
    ? el('div', { class: 'chk-detail-row' }, [valueNode, copyButton(opts.copyText, 'Copy')])
    : valueNode;

  return el('div', { class: 'chk-detail' }, [
    el('span', { class: 'chk-detail-label', text: label }),
    body,
    opts.sub ? el('p', { class: 'chk-detail-sub', text: opts.sub }) : null,
  ]);
}

function renderSecretBlockPanel(resultSlot) {
  resultSlot.textContent = '';
  const classes = getVerdictClasses('BLOCK');
  const panel = el('section', { class: classes.cardClass, role: 'alert', 'aria-live': 'assertive' }, [
    renderVerdictBadge('BLOCK'),
    el('h2', { class: 'verdict-title', text: 'Secret detected — check stopped' }),
    el('p', { class: 'verdict-copy', text: SECRET_BLOCK_MESSAGE }),
  ]);
  resultSlot.appendChild(panel);
}

function renderResultPanel(resultSlot, { kindLabel, verdict, title, summary, findings, details, notice }) {
  resultSlot.textContent = '';

  resultSlot.appendChild(
    el('p', { class: 'chk-detected mono', text: `Detected: ${kindLabel}` })
  );

  const classes = getVerdictClasses(verdict);
  const cardChildren = [
    el('div', { class: 'chk-result-top' }, [
      renderVerdictBadge(verdict),
      el('h2', { class: 'verdict-title', text: title }),
    ]),
    summary ? el('p', { class: 'verdict-copy', text: summary }) : null,
  ];

  if (Array.isArray(findings) && findings.length > 0) {
    const items = findings.map((f) =>
      el('li', { class: 'chk-finding' }, [
        el('span', { class: 'chk-finding-level mono', text: f.level }),
        el('span', { text: f.text }),
      ])
    );
    cardChildren.push(
      el('div', { class: 'chk-section' }, [
        el('h3', { class: 'chk-section-title', text: 'Findings' }),
        el('ul', { class: 'chk-findings' }, items),
      ])
    );
  }

  const validDetails = Array.isArray(details) ? details.filter(Boolean) : [];
  if (validDetails.length > 0) {
    cardChildren.push(
      el('div', { class: 'chk-section' }, [
        el('h3', { class: 'chk-section-title', text: 'Details' }),
        el('div', { class: 'chk-details' }, validDetails),
      ])
    );
  }

  if (verdict === 'ALLOW') {
    cardChildren.push(
      el('p', {
        class: 'verdict-note',
        text: 'Allow means nothing alarming was found, not that anything is safe.',
      })
    );
  }

  if (notice) {
    cardChildren.push(el('p', { class: 'chk-notice', text: notice }));
  }

  resultSlot.appendChild(el('section', { class: classes.cardClass, 'aria-live': 'polite' }, cardChildren));
}

function renderUnknownPanel(resultSlot, message) {
  resultSlot.textContent = '';
  resultSlot.appendChild(
    el('p', { class: 'chk-detected mono', text: 'Detected: unrecognized input' })
  );
  resultSlot.appendChild(
    el('section', { class: 'panel chk-unknown', role: 'status', 'aria-live': 'polite' }, [
      el('h2', { class: 'chk-unknown-title', text: 'Could not read this input' }),
      el('p', { class: 'chk-detail-text', text: message }),
    ])
  );
}

function renderHistoryList(historySlot, clearBtn, onSelect) {
  const entries = readHistory();
  historySlot.textContent = '';
  if (clearBtn) clearBtn.hidden = entries.length === 0;

  if (entries.length === 0) {
    historySlot.appendChild(
      el('p', { class: 'chk-empty-history', text: 'No checks saved in this browser yet.' })
    );
    return;
  }

  const ul = el('ul', { class: 'chk-history-list' });
  for (const entry of entries) {
    const btn = el(
      'button',
      {
        type: 'button',
        class: 'chk-history-item',
        onClick: () => onSelect(entry),
      },
      [
        renderVerdictBadge(entry.verdict),
        el('span', { class: 'chk-history-meta' }, [
          el('span', { class: 'chk-history-label', text: entry.label || 'Check' }),
          el('span', { class: 'chk-history-kind mono', text: entry.kind || '' }),
        ]),
        el('span', { class: 'chk-history-time mono', text: formatTime(entry.time) }),
      ]
    );
    ul.appendChild(el('li', {}, [btn]));
  }

  historySlot.appendChild(ul);
}

/* ============================================================
 * Main check runner
 * ============================================================ */

function initCheckPage() {
  const form = qs('#checker-form');
  const input = /** @type {HTMLTextAreaElement | null} */ (qs('#checker-input'));
  const resultSlot = qs('#checker-result');
  const historySlot = qs('#checker-history');
  const clearHistoryBtn = /** @type {HTMLButtonElement | null} */ (qs('#clear-history-btn'));
  const clearInputBtn = /** @type {HTMLButtonElement | null} */ (qs('#clear-input-btn'));
  const submitBtn = /** @type {HTMLButtonElement | null} */ (qs('#checker-submit-btn'));

  if (!form || !input || !resultSlot || !historySlot) return;

  async function runCheck(rawText) {
    const text = typeof rawText === 'string' ? rawText : '';
    const trimmed = text.trim();

    // === 1. SECRET GUARD — runs FIRST before ANY parse, storage, or RPC call ===
    if (looksLikeSecret(trimmed)) {
      input.value = '';
      try {
        sessionStorage.removeItem(PENDING_KEY);
      } catch {
        // Ignore storage errors.
      }
      renderSecretBlockPanel(resultSlot);
      input.focus();
      return;
    }

    if (!trimmed) {
      resultSlot.textContent = '';
      resultSlot.appendChild(
        el('section', { class: 'panel', role: 'status' }, [
          el('p', {
            class: 'chk-detail-text',
            text: 'Paste a transaction, signature request, link, or address first.',
          }),
        ])
      );
      input.focus();
      return;
    }

    // === 2. CLASSIFY ===
    const detection = detectInputKind(trimmed);
    if (detection.kind === 'unknown') {
      renderUnknownPanel(
        resultSlot,
        'Draut could not tell whether this is an address, a link, an eth_sendTransaction object, or EIP-712 typed data. Nothing was guessed or sent.'
      );
      return;
    }

    // Loading state
    if (submitBtn) submitBtn.disabled = true;
    resultSlot.textContent = '';
    resultSlot.appendChild(
      el('p', { class: 'chk-detected mono', text: `Detected: ${detection.label}` })
    );
    resultSlot.appendChild(
      el('div', { class: 'panel', role: 'status' }, [
        el('p', { class: 'chk-detail-text', text: 'Reading request locally and checking public chain details...' }),
      ])
    );

    try {
      let verdict = 'ALLOW';
      let title = 'Nothing flagged';
      let summary = '';
      let findings = [];
      let details = [];
      let notice = '';

      if (detection.kind === 'address') {
        const account = await lookupAccountType(trimmed);
        let token = { name: '', symbol: '' };
        if (account.type === 'Contract') {
          token = await lookupTokenMeta(trimmed);
        }

        if (account.error) {
          findings.push({ level: 'INFO', text: account.error });
        }

        details.push(
          renderDetailRow('Full address', trimmed, { mono: true, copyText: trimmed }),
          renderDetailRow('Account type on Robinhood Chain', account.type || 'Unknown'),
          token.name || token.symbol
            ? renderDetailRow(
                'Token',
                [token.name, token.symbol ? `(${token.symbol})` : ''].filter(Boolean).join(' ')
              )
            : null
        );
        verdict = computeVerdict(findings);
        title = verdict === 'ALLOW' ? 'Address inspected' : 'Review address details';
        summary =
          account.type === 'Contract'
            ? 'This address holds deployed contract code on Robinhood Chain (4663).'
            : account.type === 'Plain wallet'
              ? 'This address holds no contract code on Robinhood Chain (4663).'
              : 'Address format is valid. Chain code lookup could not be completed.';
        notice = 'Only this address was queried against the Robinhood Chain RPC.';
      } else if (detection.kind === 'url' || detection.kind === 'hostname') {
        const analysis = analyzeHostname(detection.hostname || trimmed, detection.parsed || null);
        findings = analysis.findings;
        verdict = computeVerdict(findings);
        title =
          verdict === 'BLOCK'
            ? 'Suspicious link detected'
            : verdict === 'WARN'
              ? 'Link needs a closer look'
              : 'No lookalike patterns spotted';
        summary =
          verdict === 'ALLOW'
            ? 'No obvious punycode or spoofing pattern was found in the hostname.'
            : 'Check the exact domain letter by letter before opening it or connecting a wallet.';
        details.push(
          renderDetailRow('Bare hostname', analysis.hostname, {
            mono: true,
            copyText: analysis.hostname,
          })
        );
        notice = 'Only the bare hostname was inspected. The full URL path and query never leave your browser.';
      } else if (detection.kind === 'tx-json') {
        const tx = detection.parsed;
        const to = typeof tx.to === 'string' ? tx.to.trim() : '';
        const rawData = typeof tx.data === 'string' ? tx.data : typeof tx.input === 'string' ? tx.input : '0x';
        const valueWei = toBigIntAmount(tx.value);
        const decoded = decodeCalldata(rawData);

        findings = [...decoded.findings];

        if (tx.chainId !== undefined) {
          const parsedChain = toBigIntAmount(tx.chainId);
          if (parsedChain !== null && parsedChain !== BigInt(CHAIN_ID)) {
            findings.push({
              level: 'WARN',
              text: `This transaction targets chain ID ${parsedChain.toString()}, not ${CHAIN_NAME} (${CHAIN_ID}).`,
            });
          }
        }

        let accountType = '';
        let tokenMeta = { name: '', symbol: '' };
        if (/^0x[0-9a-fA-F]{40}$/.test(to)) {
          const acct = await lookupAccountType(to);
          accountType = acct.type;
          if (acct.error) findings.push({ level: 'INFO', text: acct.error });
          if (accountType === 'Contract' && !decoded.isEmpty) {
            tokenMeta = await lookupTokenMeta(to);
          }
        }

        const valueEth = valueWei !== null ? `${formatWeiToEth(valueWei)} ETH` : 'Unreadable amount';
        const valueWeiText = valueWei !== null ? `${valueWei.toString()} wei` : '';

        details.push(
          renderDetailRow('Function', decoded.fnName, { mono: true, sub: decoded.meaning }),
          decoded.spender
            ? renderDetailRow('Who gets permission', decoded.spender, {
                mono: true,
                copyText: decoded.spender,
                sub: decoded.amountLabel || undefined,
              })
            : null,
          decoded.recipient
            ? renderDetailRow('Full recipient', decoded.recipient, {
                mono: true,
                copyText: decoded.recipient,
                sub: decoded.amountLabel || undefined,
              })
            : to
              ? renderDetailRow('Full target address', to, { mono: true, copyText: to })
              : null,
          !decoded.spender && !decoded.recipient && decoded.amountLabel
            ? renderDetailRow('Amount', decoded.amountLabel)
            : null,
          renderDetailRow('Value', valueEth, { sub: valueWeiText || undefined }),
          tokenMeta.name || tokenMeta.symbol
            ? renderDetailRow(
                'Token',
                [tokenMeta.name, tokenMeta.symbol ? `(${tokenMeta.symbol})` : ''].filter(Boolean).join(' ')
              )
            : null,
          accountType ? renderDetailRow('Target type', accountType) : null
        );

        verdict = computeVerdict(findings);
        title =
          verdict === 'BLOCK'
            ? 'Clear risk in this transaction'
            : verdict === 'WARN'
              ? 'Permission or call needs review'
              : 'Plain transaction — nothing flagged';
        summary = decoded.meaning;
        notice =
          'Calldata was decoded in your browser. Only the target address was read on Robinhood Chain.';
      } else if (detection.kind === 'typed-data') {
        const decoded = decodeTypedDataForReview(detection.parsed);
        const isUnlimited = decoded.amount.toLowerCase().includes('unlimited');
        const isAllItems = decoded.amount.toLowerCase().includes('all tokens');

        if (isUnlimited || isAllItems) {
          findings.push({
            level: 'WARN',
            text: `Grants ${decoded.amount.toLowerCase()} to the spender listed below.`,
          });
        } else {
          findings.push({
            level: 'INFO',
            text: 'Signing typed data does not send an on-chain transaction right away, but it can grant permission to spend later.',
          });
        }

        if (decoded.domainChainId && decoded.domainChainId !== CHAIN_ID) {
          findings.push({
            level: 'WARN',
            text: `This signature targets chain ID ${decoded.domainChainId}, not ${CHAIN_NAME} (${CHAIN_ID}).`,
          });
        }

        let tokenMeta = { name: '', symbol: '' };
        const msg = detection.parsed?.message;
        const tokenAddr =
          typeof msg?.details?.token === 'string'
            ? msg.details.token
            : typeof msg?.token === 'string'
              ? msg.token
              : '';
        if (/^0x[0-9a-fA-F]{40}$/.test(tokenAddr)) {
          tokenMeta = await lookupTokenMeta(tokenAddr);
        }

        let spenderType = '';
        if (/^0x[0-9a-fA-F]{40}$/.test(decoded.spender)) {
          const acct = await lookupAccountType(decoded.spender);
          spenderType = acct.type;
        }

        details.push(
          renderDetailRow('Primary type', decoded.primaryType, { mono: true }),
          renderDetailRow('Domain', decoded.domainChainId ? `${decoded.domainName} (chain ${decoded.domainChainId})` : decoded.domainName),
          renderDetailRow('Who gets permission', decoded.spender, {
            mono: /^0x[0-9a-fA-F]{40}$/.test(decoded.spender),
            copyText: /^0x[0-9a-fA-F]{40}$/.test(decoded.spender) ? decoded.spender : '',
            sub: spenderType || undefined,
          }),
          renderDetailRow('How much at most', decoded.amount),
          renderDetailRow('Until when', decoded.until),
          tokenMeta.name || tokenMeta.symbol
            ? renderDetailRow(
                'Token',
                [tokenMeta.name, tokenMeta.symbol ? `(${tokenMeta.symbol})` : ''].filter(Boolean).join(' ')
              )
            : null,
          decoded.verifyingContract
            ? renderDetailRow('Verifying contract', decoded.verifyingContract, {
                mono: true,
                copyText: decoded.verifyingContract,
              })
            : null
        );

        verdict = computeVerdict(findings);
        title =
          verdict === 'BLOCK'
            ? 'Dangerous signature request'
            : verdict === 'WARN'
              ? 'Signature grants broad permission'
              : 'Typed data decoded — nothing flagged';
        summary = `Signature request for ${decoded.domainName} (${decoded.primaryType}).`;
        notice =
          'The signature JSON never left your browser. Only public token and spender addresses were checked on Robinhood Chain.';
      }

      renderResultPanel(resultSlot, {
        kindLabel: detection.label,
        verdict,
        title,
        summary,
        findings,
        details,
        notice,
      });

      // Save to history (only after passing secret guard and parsing cleanly).
      saveHistory({
        kind: detection.label,
        label: makeShortLabel(detection, trimmed),
        verdict,
        time: new Date().toISOString(),
        replay: trimmed,
      });
      renderHistoryList(historySlot, clearHistoryBtn, (entry) => {
        if (!entry || typeof entry.replay !== 'string') return;
        input.value = entry.replay;
        runCheck(entry.replay);
      });
    } catch {
      renderUnknownPanel(
        resultSlot,
        'Something went wrong while reading this request. No details were sent off your device.'
      );
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  // Form submit
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    runCheck(input.value);
  });

  // Clear textarea button
  if (clearInputBtn) {
    clearInputBtn.addEventListener('click', () => {
      input.value = '';
      resultSlot.textContent = '';
      input.focus();
    });
  }

  // Sample buttons fill the field cleanly (user can inspect or click Check it).
  for (const btn of qsa('[data-sample]')) {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-sample') || '';
      const sample = SAMPLES[key];
      if (!sample) return;
      input.value = sample;
      input.focus();
      toast('Sample loaded. Press "Check it" to inspect.');
    });
  }

  // Clear history
  if (clearHistoryBtn) {
    clearHistoryBtn.addEventListener('click', () => {
      clearHistoryStorage();
      renderHistoryList(historySlot, clearHistoryBtn, () => {});
      toast('History cleared.');
    });
  }

  // Initial history render
  renderHistoryList(historySlot, clearHistoryBtn, (entry) => {
    if (!entry || typeof entry.replay !== 'string') return;
    input.value = entry.replay;
    runCheck(entry.replay);
  });

  // Auto-run pending request from landing page, then remove key.
  let pending = null;
  try {
    pending = sessionStorage.getItem(PENDING_KEY);
    if (pending !== null) {
      sessionStorage.removeItem(PENDING_KEY);
    }
  } catch {
    pending = null;
  }

  if (pending && pending.trim()) {
    input.value = pending;
    runCheck(pending);
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  initCheckPage();
}
