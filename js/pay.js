/**
 * Draut account & prepaid balance logic for Robinhood Chain (4663).
 *
 * Hard rules:
 * - No private key, seed phrase, or mnemonic fields anywhere.
 * - While signed out, balance / add funds / withdraw / spending keys panels are not rendered.
 * - Sign-in signature lives in memory for the session only; never stored or sent anywhere.
 * - BigInt string maths only for all ETH/wei conversions; no parseFloat or Number for wei values.
 * - Every write runs requireChain() and confirmSend() showing full recipient PAYMENTS address.
 * - Never requests a token approval.
 * - Every failure path shows a plain human sentence; raw RPC errors never reach the person.
 */

import { qs, el, copyButton } from './ui.js';
import {
  CHAIN_ID,
  wallet,
  openConnectPanel,
  getProvider,
  requireChain,
  confirmSend,
  rpc,
  personalSign,
  signTypedData,
  humanizeError,
  formatBigIntGrouped,
} from './wallet.js';
import { ethCall } from './chain.js';

export const NEON_URL = 'https://ep-bitter-hat-bncd3n3m.apirest.c-10.us-east-2.aws.neon.tech/neondb/rest/v1';
export const NEON_AUTH = 'https://ep-bitter-hat-bncd3n3m.neonauth.c-10.us-east-2.aws.neon.tech/neondb/auth';
export const REGISTRY_ADDRESS = '0xfC5f2E62aAa404146e78BaaB4490f4431711417a';
export const PAYMENTS_ADDRESS = '0x3ec771D484174b3341d5e49078a839Fd4C4eAd39';

const PAYMENTS = '0x3ec771D484174b3341d5e49078a839Fd4C4eAd39'; // DrautPayments on chain 4663
const REGISTRY = '0xfC5f2E62aAa404146e78BaaB4490f4431711417a'; // DrautRegistry

const SEL_BALANCE_OF = '0x70a08231';
const SEL_DEPOSIT = '0xd0e30db0';
const SEL_WITHDRAW = '0x2e1a7d4d';
const SEL_NONCE_OF = '0xed2a2d64';

const WEI_PER_ETH = 10n ** 18n;
const DISPLAY_DIVISOR = 10n ** 12n; // 18 - 6 decimals
const ETH_INPUT_RE = /^\d*(?:\.\d{0,18})?$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

const RECEIPT_POLL_INTERVAL_MS = 3000;
const RECEIPT_MAX_WAIT_MS = 90000;
const KEYS_STORAGE_KEY = 'draut.keys';
const WRONG_CHAIN_TEXT = 'Switch to Robinhood Chain to continue.';
const REVOKE_TRUTH_TEXT =
  'Removed from this browser. To make the signature itself useless, spend or withdraw so the contract nonce moves on.';
const CONTRACT_WARNING_TEXT =
  'This is the only Draut payment contract. Do not send funds to any other address that claims to be ours.';

/* ============================================================
 * Pure BigInt amount & calldata helpers
 * ============================================================ */

/**
 * Parse a decimal ETH string into exact wei as BigInt using string maths only.
 * Rejects empty strings, negative values, scientific notation, letters, and >18 decimal places.
 * @param {unknown} raw
 * @returns {bigint | null}
 */
export function parseEthToWei(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.') return null;
  if (!ETH_INPUT_RE.test(trimmed)) return null;

  const parts = trimmed.split('.');
  const wholeStr = parts[0] || '0';
  const fracStr = (parts[1] || '').padEnd(18, '0');
  return BigInt(wholeStr) * WEI_PER_ETH + BigInt(fracStr);
}

/**
 * Format wei to 6 decimal places using BigInt maths only (truncated, never float).
 * @param {bigint} wei
 * @returns {string}
 */
export function formatWeiTo6(wei) {
  const whole = wei / WEI_PER_ETH;
  const frac6 = (wei % WEI_PER_ETH) / DISPLAY_DIVISOR;
  return `${formatBigIntGrouped(whole)}.${frac6.toString().padStart(6, '0')}`;
}

/**
 * Format wei to an exact decimal ETH string (no trailing zeros, no commas) for inputs and review text.
 * @param {bigint} wei
 * @returns {string}
 */
export function formatWeiExact(wei) {
  const whole = wei / WEI_PER_ETH;
  const frac = wei % WEI_PER_ETH;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(18, '0').replace(/0+$/, '');
  return `${whole.toString()}.${fracStr}`;
}

export function padAddressWord(address) {
  return address.trim().slice(2).toLowerCase().padStart(64, '0');
}

export function padUint256Word(value) {
  return value.toString(16).padStart(64, '0');
}

export function encodeBalanceOf(address) {
  return `${SEL_BALANCE_OF}${padAddressWord(address)}`;
}

export function encodeWithdraw(wei) {
  return `${SEL_WITHDRAW}${padUint256Word(wei)}`;
}

export function encodeNonceOf(address) {
  return `${SEL_NONCE_OF}${padAddressWord(address)}`;
}

export function buildSignInMessage(address, nonceHex, isoTimestamp) {
  return [
    'Sign in to Draut',
    '',
    `Address: ${address}`,
    'Chain: Robinhood Chain (4663)',
    `Nonce: ${nonceHex}`,
    `Issued: ${isoTimestamp}`,
    '',
    'This signature proves you own this wallet. It costs no gas, moves nothing, and grants no permission.',
  ].join('\n');
}

function generateNonceHex() {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  }
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

function parseHexBigInt(hex) {
  if (typeof hex !== 'string') return null;
  const trimmed = hex.trim();
  if (!/^0x[0-9a-fA-F]+$/.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

export function buildSpendTypedData(user, amountWei, nonceBig, deadlineSecBig) {
  return {
    domain: {
      name: 'Draut',
      version: '1',
      chainId: CHAIN_ID,
      verifyingContract: PAYMENTS,
    },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      Spend: [
        { name: 'user', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Spend',
    message: {
      user,
      amount: amountWei.toString(),
      nonce: nonceBig.toString(),
      deadline: deadlineSecBig.toString(),
    },
  };
}

/* ============================================================
 * Session state (signature kept in memory only)
 * ============================================================ */

let sessionAddress = null;
let sessionSignature = null;
let currentBalanceWei = null; // bigint | null
let balanceFailed = false;
let balanceLoading = false;
let activeBusyAction = false;
let authInFlight = false;
let lastKnownChainId = null;

function isSignedIn() {
  return Boolean(
    sessionAddress &&
      sessionSignature &&
      wallet.address &&
      wallet.address.toLowerCase() === sessionAddress.toLowerCase()
  );
}

function isRightChain() {
  return wallet.chainId === CHAIN_ID;
}

/* ============================================================
 * Local spending keys storage
 * ============================================================ */

function readStoredKeys() {
  try {
    const raw = localStorage.getItem(KEYS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStoredKeys(items) {
  try {
    localStorage.setItem(KEYS_STORAGE_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

function makeKeyId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `k-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function formatDeadlineUtc(secStr) {
  try {
    const sec = BigInt(secStr);
    const ms = sec * 1000n;
    const date = new Date(ms.toString().length <= 15 ? parseInt(ms.toString(), 10) : 0);
    if (Number.isNaN(date.getTime())) return '—';
    return `${date.toISOString().slice(0, 10)} UTC`;
  } catch {
    return '—';
  }
}

/* ============================================================
 * Receipt polling (every 3s up to 90s)
 * ============================================================ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollTransactionReceipt(txHash) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < RECEIPT_MAX_WAIT_MS) {
    await sleep(RECEIPT_POLL_INTERVAL_MS);
    const res = await rpc('eth_getTransactionReceipt', [txHash]);
    if (!res.error && res.result && typeof res.result === 'object') {
      const status = String(res.result.status || '').toLowerCase();
      if (status === '0x1' || status === '0x01') {
        return 'confirmed';
      }
      if (status === '0x0' || status === '0x00') {
        return 'failed';
      }
    }
  }
  return 'timeout';
}

/* ============================================================
 * UI helpers
 * ============================================================ */

function setGlobalStatus(message) {
  const slot = qs('#account-status');
  if (!slot) return;
  slot.textContent = '';
  if (!message) return;
  slot.appendChild(el('p', { class: 'ac-notice', text: message }));
}

function renderPanelNotice(slot, message, hash = '') {
  if (!slot) return;
  slot.textContent = '';
  if (!message) return;

  const box = el('div', { class: 'ac-notice ac-notice-in-panel' }, [
    el('span', { text: message }),
  ]);

  if (hash) {
    box.appendChild(
      el('div', { class: 'ac-notice-row' }, [
        el('span', { class: 'ac-hash-line', text: hash }),
        copyButton(hash, 'Copy'),
      ])
    );
  }

  slot.appendChild(box);
}

/* ============================================================
 * Balance read
 * ============================================================ */

async function refreshBalance() {
  if (!isSignedIn() || !sessionAddress) return;
  balanceLoading = true;
  balanceFailed = false;
  updateBalanceDisplay();

  const res = await ethCall(PAYMENTS, encodeBalanceOf(sessionAddress));
  balanceLoading = false;

  if (res.error) {
    currentBalanceWei = null;
    balanceFailed = true;
  } else {
    const parsed = parseHexBigInt(res.result);
    if (parsed === null) {
      currentBalanceWei = null;
      balanceFailed = true;
    } else {
      currentBalanceWei = parsed;
      balanceFailed = false;
    }
  }

  updateBalanceDisplay();
  syncWriteControls();
}

function updateBalanceDisplay() {
  const slot = qs('#ac-balance-slot');
  if (!slot) return;

  if (balanceLoading) {
    slot.replaceChildren(
      el('p', { class: 'ac-desc', text: 'Reading balance from Robinhood Chain...' })
    );
    return;
  }

  if (balanceFailed || currentBalanceWei === null) {
    slot.replaceChildren(
      el('div', { class: 'ac-notice ac-notice-in-panel' }, [
        el('div', { class: 'ac-notice-row' }, [
          el('span', { text: 'Could not read your balance right now.' }),
          el('button', {
            type: 'button',
            class: 'btn-secondary btn-compact',
            text: 'Retry',
            onClick: () => refreshBalance(),
          }),
        ]),
      ])
    );
    return;
  }

  slot.replaceChildren(
    el('div', { class: 'ac-balance-line' }, [
      el('p', { class: 'ac-balance-num', text: formatWeiTo6(currentBalanceWei) }),
      el('span', { class: 'ac-balance-unit', text: 'ETH' }),
    ])
  );
}

function syncWriteControls() {
  const wrongChain = !isRightChain();
  const chainBanner = qs('#ac-chain-banner');
  if (chainBanner) {
    chainBanner.hidden = !wrongChain;
  }

  const addBtn = /** @type {HTMLButtonElement | null} */ (qs('#ac-add-btn'));
  const withdrawBtn = /** @type {HTMLButtonElement | null} */ (qs('#ac-withdraw-btn'));
  const maxBtn = /** @type {HTMLButtonElement | null} */ (qs('#ac-max-btn'));
  const createKeyBtn = /** @type {HTMLButtonElement | null} */ (qs('#ac-create-key-btn'));

  if (addBtn) {
    addBtn.disabled = wrongChain || activeBusyAction;
  }
  if (withdrawBtn) {
    withdrawBtn.disabled = wrongChain || activeBusyAction;
  }
  if (maxBtn) {
    maxBtn.disabled =
      wrongChain || activeBusyAction || currentBalanceWei === null || currentBalanceWei <= 0n;
  }
  if (createKeyBtn) {
    createKeyBtn.disabled = wrongChain || activeBusyAction;
  }
}

/* ============================================================
 * Spending keys rendering
 * ============================================================ */

function renderSpendingKeys(statusSlot) {
  const container = qs('#ac-keys-container');
  if (!container) return;

  const allKeys = readStoredKeys();
  const mine = sessionAddress
    ? allKeys.filter((k) => String(k.user || '').toLowerCase() === sessionAddress.toLowerCase())
    : [];

  if (mine.length === 0) {
    container.replaceChildren(
      el('p', { class: 'ac-empty', text: 'No spending keys saved in this browser.' })
    );
    return;
  }

  const list = el('ul', { class: 'ac-keys-list' });
  for (const key of mine) {
    const revokeBtn = el('button', {
      type: 'button',
      class: 'btn-secondary btn-compact',
      text: 'Revoke',
      onClick: () => {
        const next = readStoredKeys().filter((item) => item.id !== key.id);
        writeStoredKeys(next);
        renderSpendingKeys(statusSlot);
        renderPanelNotice(statusSlot, REVOKE_TRUTH_TEXT);
      },
    });

    list.appendChild(
      el('li', { class: 'ac-key-item' }, [
        el('div', { class: 'ac-key-top' }, [
          el('p', { class: 'ac-key-name', text: String(key.name || 'Unnamed key') }),
          el('div', { class: 'ac-key-meta' }, [
            el('span', { class: 'chip', text: `${key.amountEth || '0'} ETH / DAY` }),
            el('span', { class: 'chip', text: `EXPIRES ${formatDeadlineUtc(key.deadline)}` }),
          ]),
        ]),
        el('div', { class: 'ac-key-sig-row' }, [
          el('p', { class: 'ac-key-sig', text: String(key.signature || '') }),
          copyButton(String(key.signature || ''), 'Copy'),
        ]),
        el('div', { class: 'ac-key-actions' }, [
          copyButton(JSON.stringify(key, null, 2), 'Copy JSON'),
          revokeBtn,
        ]),
      ])
    );
  }

  container.replaceChildren(list);
}

/* ============================================================
 * Signed-in view builder (not mounted until signed in)
 * ============================================================ */

function renderAccountView() {
  const signedOutPanel = qs('#signed-out-panel');
  const root = qs('#signed-in-root');
  if (!signedOutPanel || !root) return;

  const connectBtn = qs('#account-connect-btn');
  const connectTitle = qs('#account-connect-title');
  const connectNote = qs('#account-connect-note');
  const connectPromise = qs('#account-connect-promise');
  const needsSignIn = Boolean(wallet.address) && !isSignedIn();

  if (connectBtn) {
    connectBtn.textContent = needsSignIn ? 'Sign in with wallet' : 'Connect wallet';
  }
  if (connectTitle) {
    connectTitle.textContent = needsSignIn ? 'Sign in with your wallet' : 'Connect your wallet';
  }
  if (connectNote) {
    connectNote.textContent = needsSignIn
      ? 'Your wallet is connected. Sign a message to prove you own this address. It costs no gas and grants no permission.'
      : 'Choose a wallet to continue. Draut only reads your public address until you sign in.';
  }
  if (connectPromise) {
    connectPromise.textContent = needsSignIn
      ? 'Signing proves you own this address. It costs no gas and grants no permission.'
      : 'Connecting shows us your public address. Nothing more.';
  }

  if (!isSignedIn()) {
    signedOutPanel.hidden = false;
    root.replaceChildren();
    return;
  }

  signedOutPanel.hidden = true;

  const address = sessionAddress;

  // Wrong-chain banner (shown whenever chainId !== 4663)
  const chainBanner = el(
    'div',
    { id: 'ac-chain-banner', class: 'ac-notice', hidden: isRightChain() },
    [
      el('div', { class: 'ac-notice-row' }, [
        el('span', { text: WRONG_CHAIN_TEXT }),
        el('button', {
          type: 'button',
          class: 'btn-primary btn-compact',
          text: 'Switch network',
          onClick: async () => {
            await requireChain();
            syncWriteControls();
          },
        }),
      ]),
    ]
  );

  // 1. Address panel
  const signOutBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-compact',
    text: 'Sign out',
    onClick: () => {
      sessionAddress = null;
      sessionSignature = null;
      currentBalanceWei = null;
      balanceFailed = false;
      setGlobalStatus('Signed out.');
      renderAccountView();
    },
  });

  const addressPanel = el('section', { class: 'panel ac-panel', 'aria-label': 'Signed-in address' }, [
    el('div', { class: 'ac-panel-head' }, [
      el('span', { class: 'ac-label ac-label-gold', text: 'SIGNED IN' }),
      signOutBtn,
    ]),
    el('div', { class: 'ac-mono-row' }, [
      el('p', { class: 'ac-mono-val', text: address }),
      copyButton(address, 'Copy'),
    ]),
  ]);

  // 2. Balance panel
  const balancePanel = el('section', { class: 'panel ac-panel', 'aria-label': 'Prepaid balance' }, [
    el('span', { class: 'ac-label', text: 'PREPAID BALANCE' }),
    el('div', { id: 'ac-balance-slot' }),
    el('div', { class: 'ac-contract-box' }, [
      el('div', { class: 'ac-mono-row' }, [
        el('p', { class: 'ac-mono-val', text: PAYMENTS }),
        copyButton(PAYMENTS, 'Copy'),
      ]),
      el('p', { class: 'ac-desc', text: CONTRACT_WARNING_TEXT }),
    ]),
  ]);

  // 3. Add funds panel
  const addInput = /** @type {HTMLInputElement} */ (
    el('input', {
      id: 'ac-add-input',
      class: 'ac-input',
      type: 'text',
      inputmode: 'decimal',
      pattern: '^\\d*\\.?\\d{0,18}$',
      autocomplete: 'off',
      placeholder: '0.01',
    })
  );
  const addStatus = el('div', { role: 'status', 'aria-live': 'polite' });
  const addBtn = /** @type {HTMLButtonElement} */ (
    el('button', {
      id: 'ac-add-btn',
      type: 'submit',
      class: 'btn-primary',
      text: 'Add funds',
    })
  );

  const quickRow = el('div', { class: 'ac-quick-row' });
  for (const preset of ['0.01', '0.05', '0.1']) {
    quickRow.appendChild(
      el('button', {
        type: 'button',
        class: 'btn-secondary btn-compact',
        text: preset,
        onClick: () => {
          addInput.value = preset;
          renderPanelNotice(addStatus, '');
        },
      })
    );
  }

  const addForm = el('form', { class: 'ac-form', novalidate: true }, [
    el('div', { class: 'ac-field' }, [
      el('label', { class: 'ac-label', for: 'ac-add-input', text: 'AMOUNT IN ETH' }),
      addInput,
    ]),
    quickRow,
    addBtn,
    addStatus,
  ]);

  addForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    renderPanelNotice(addStatus, '');

    if (!isRightChain()) {
      renderPanelNotice(addStatus, WRONG_CHAIN_TEXT);
      return;
    }

    const wei = parseEthToWei(addInput.value);
    if (wei === null) {
      renderPanelNotice(addStatus, 'Enter a valid amount with up to 18 decimal places.');
      return;
    }
    if (wei <= 0n) {
      renderPanelNotice(addStatus, 'Enter an amount greater than zero.');
      return;
    }

    activeBusyAction = true;
    syncWriteControls();

    try {
      const onChain = await requireChain();
      if (!onChain) {
        renderPanelNotice(addStatus, WRONG_CHAIN_TEXT);
        return;
      }

      const confirmed = await confirmSend({
        to: PAYMENTS,
        valueWei: wei,
        data: SEL_DEPOSIT,
        summary: 'This adds to your own balance. You can withdraw it again at any time.',
      });
      if (!confirmed) {
        renderPanelNotice(addStatus, 'Cancelled. Nothing was sent.');
        return;
      }

      const provider = getProvider();
      if (!provider || !wallet.address) {
        renderPanelNotice(addStatus, 'Your wallet was disconnected. Nothing was sent.');
        return;
      }
      const txHash = await provider.request({
        method: 'eth_sendTransaction',
        params: [
          {
            from: wallet.address,
            to: PAYMENTS,
            value: `0x${wei.toString(16)}`,
            data: SEL_DEPOSIT,
          },
        ],
      });

      const hash = String(txHash || '');
      renderPanelNotice(addStatus, 'Waiting for the chain...', hash);

      const outcome = await pollTransactionReceipt(hash);
      if (outcome === 'confirmed') {
        addInput.value = '';
        renderPanelNotice(addStatus, 'Added', hash);
        await refreshBalance();
      } else if (outcome === 'failed') {
        renderPanelNotice(addStatus, 'The transaction failed. No funds moved.', hash);
      } else {
        renderPanelNotice(addStatus, 'Still pending. Your balance updates when it lands.', hash);
      }
    } catch (err) {
      renderPanelNotice(addStatus, humanizeError(err));
    } finally {
      activeBusyAction = false;
      syncWriteControls();
    }
  });

  const addPanel = el('section', { class: 'panel ac-panel', 'aria-label': 'Add funds' }, [
    el('h2', { class: 'ac-title', text: 'Add funds' }),
    addForm,
  ]);

  // 4. Take funds back panel
  const withdrawInput = /** @type {HTMLInputElement} */ (
    el('input', {
      id: 'ac-withdraw-input',
      class: 'ac-input',
      type: 'text',
      inputmode: 'decimal',
      pattern: '^\\d*\\.?\\d{0,18}$',
      autocomplete: 'off',
      placeholder: '0.01',
    })
  );
  const maxBtn = /** @type {HTMLButtonElement} */ (
    el('button', {
      id: 'ac-max-btn',
      type: 'button',
      class: 'btn-secondary',
      text: 'Max',
      onClick: () => {
        if (currentBalanceWei !== null && currentBalanceWei > 0n) {
          withdrawInput.value = formatWeiExact(currentBalanceWei);
          renderPanelNotice(withdrawStatus, '');
        }
      },
    })
  );
  const withdrawStatus = el('div', { role: 'status', 'aria-live': 'polite' });
  const withdrawBtn = /** @type {HTMLButtonElement} */ (
    el('button', {
      id: 'ac-withdraw-btn',
      type: 'submit',
      class: 'btn-primary',
      text: 'Withdraw',
    })
  );

  const withdrawForm = el('form', { class: 'ac-form', novalidate: true }, [
    el('div', { class: 'ac-field' }, [
      el('label', { class: 'ac-label', for: 'ac-withdraw-input', text: 'AMOUNT IN ETH' }),
      el('div', { class: 'ac-input-row' }, [withdrawInput, maxBtn]),
    ]),
    withdrawBtn,
    withdrawStatus,
  ]);

  withdrawForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    renderPanelNotice(withdrawStatus, '');

    if (!isRightChain()) {
      renderPanelNotice(withdrawStatus, WRONG_CHAIN_TEXT);
      return;
    }

    const wei = parseEthToWei(withdrawInput.value);
    if (wei === null) {
      renderPanelNotice(withdrawStatus, 'Enter a valid amount with up to 18 decimal places.');
      return;
    }
    if (wei <= 0n) {
      renderPanelNotice(withdrawStatus, 'Enter an amount greater than zero.');
      return;
    }
    if (currentBalanceWei === null) {
      renderPanelNotice(withdrawStatus, 'Wait for your balance to load before withdrawing.');
      return;
    }
    if (wei > currentBalanceWei) {
      renderPanelNotice(withdrawStatus, 'That amount is higher than your balance.');
      return;
    }

    activeBusyAction = true;
    syncWriteControls();

    try {
      const onChain = await requireChain();
      if (!onChain) {
        renderPanelNotice(withdrawStatus, WRONG_CHAIN_TEXT);
        return;
      }

      const data = encodeWithdraw(wei);
      const confirmed = await confirmSend({
        to: PAYMENTS,
        valueWei: 0n,
        data,
        summary: `Withdraw ${formatWeiExact(wei)} ETH (${wei.toString()} wei). This returns your own funds to your wallet. Draut cannot stop it.`,
      });
      if (!confirmed) {
        renderPanelNotice(withdrawStatus, 'Cancelled. Nothing was sent.');
        return;
      }

      const provider = getProvider();
      if (!provider || !wallet.address) {
        renderPanelNotice(withdrawStatus, 'Your wallet was disconnected. Nothing was sent.');
        return;
      }
      const txHash = await provider.request({
        method: 'eth_sendTransaction',
        params: [
          {
            from: wallet.address,
            to: PAYMENTS,
            value: '0x0',
            data,
          },
        ],
      });

      const hash = String(txHash || '');
      renderPanelNotice(withdrawStatus, 'Waiting for the chain...', hash);

      const outcome = await pollTransactionReceipt(hash);
      if (outcome === 'confirmed') {
        withdrawInput.value = '';
        renderPanelNotice(withdrawStatus, 'Withdrawn', hash);
        await refreshBalance();
      } else if (outcome === 'failed') {
        renderPanelNotice(withdrawStatus, 'The transaction failed. No funds moved.', hash);
      } else {
        renderPanelNotice(withdrawStatus, 'Still pending. Your balance updates when it lands.', hash);
      }
    } catch (err) {
      renderPanelNotice(withdrawStatus, humanizeError(err));
    } finally {
      activeBusyAction = false;
      syncWriteControls();
    }
  });

  const withdrawPanel = el('section', { class: 'panel ac-panel', 'aria-label': 'Take funds back' }, [
    el('h2', { class: 'ac-title', text: 'Take funds back' }),
    withdrawForm,
  ]);

  const moveGrid = el('div', { class: 'ac-grid' }, [addPanel, withdrawPanel]);

  // 5. Spending keys panel
  const keyNameInput = /** @type {HTMLInputElement} */ (
    el('input', {
      id: 'ac-key-name',
      class: 'ac-input',
      type: 'text',
      maxlength: '64',
      autocomplete: 'off',
      placeholder: 'Browser checker',
    })
  );
  const keyLimitInput = /** @type {HTMLInputElement} */ (
    el('input', {
      id: 'ac-key-limit',
      class: 'ac-input',
      type: 'text',
      inputmode: 'decimal',
      pattern: '^\\d*\\.?\\d{0,18}$',
      autocomplete: 'off',
      placeholder: '0.01',
    })
  );
  const keyStatus = el('div', { role: 'status', 'aria-live': 'polite' });
  const createKeyBtn = /** @type {HTMLButtonElement} */ (
    el('button', {
      id: 'ac-create-key-btn',
      type: 'submit',
      class: 'btn-primary',
      text: 'Create spending key',
    })
  );

  const keyForm = el('form', { class: 'ac-form', novalidate: true }, [
    el('div', { class: 'ac-key-fields' }, [
      el('div', { class: 'ac-field' }, [
        el('label', { class: 'ac-label', for: 'ac-key-name', text: 'KEY NAME' }),
        keyNameInput,
      ]),
      el('div', { class: 'ac-field' }, [
        el('label', { class: 'ac-label', for: 'ac-key-limit', text: 'DAILY LIMIT IN ETH' }),
        keyLimitInput,
      ]),
    ]),
    el('div', { class: 'ac-quick-row' }, [createKeyBtn]),
    keyStatus,
  ]);

  keyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    renderPanelNotice(keyStatus, '');

    if (!isRightChain()) {
      renderPanelNotice(keyStatus, WRONG_CHAIN_TEXT);
      return;
    }

    const name = keyNameInput.value.trim();
    if (!name) {
      renderPanelNotice(keyStatus, 'Give this spending key a short name.');
      return;
    }

    const limitWei = parseEthToWei(keyLimitInput.value);
    if (limitWei === null) {
      renderPanelNotice(keyStatus, 'Enter a valid daily limit with up to 18 decimal places.');
      return;
    }
    if (limitWei <= 0n) {
      renderPanelNotice(keyStatus, 'Enter a daily limit greater than zero.');
      return;
    }

    activeBusyAction = true;
    syncWriteControls();

    try {
      const onChain = await requireChain();
      if (!onChain) {
        renderPanelNotice(keyStatus, WRONG_CHAIN_TEXT);
        return;
      }

      const nonceRes = await ethCall(PAYMENTS, encodeNonceOf(wallet.address));
      const nonceBig = !nonceRes.error ? parseHexBigInt(nonceRes.result) : null;
      if (nonceBig === null) {
        renderPanelNotice(keyStatus, 'Could not read your account nonce right now. Please try again.');
        return;
      }

      const deadlineSec = BigInt(Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60);
      const typedData = buildSpendTypedData(wallet.address, limitWei, nonceBig, deadlineSec);
      const signRes = await signTypedData(typedData);

      if (signRes.error || !signRes.result) {
        renderPanelNotice(keyStatus, signRes.error || 'Could not create the spending key.');
        return;
      }

      const record = {
        id: makeKeyId(),
        name,
        user: wallet.address,
        amountWei: limitWei.toString(),
        amountEth: formatWeiExact(limitWei),
        nonce: nonceBig.toString(),
        deadline: deadlineSec.toString(),
        signature: signRes.result,
        createdAt: new Date().toISOString(),
      };

      const existing = readStoredKeys();
      existing.unshift(record);
      writeStoredKeys(existing);

      keyNameInput.value = '';
      keyLimitInput.value = '';
      renderSpendingKeys(keyStatus);
      renderPanelNotice(keyStatus, 'Spending key saved in this browser.');
    } catch (err) {
      renderPanelNotice(keyStatus, humanizeError(err));
    } finally {
      activeBusyAction = false;
      syncWriteControls();
    }
  });

  const keysPanel = el('section', { class: 'panel ac-panel', 'aria-label': 'Spending keys' }, [
    el('h2', { class: 'ac-title', text: 'Spending keys' }),
    el('p', {
      class: 'ac-desc',
      text: 'A key lets a tool spend from your balance, up to a daily limit you set. Every charge still needs a signature from you.',
    }),
    keyForm,
    el('div', { id: 'ac-keys-container' }),
  ]);

  root.replaceChildren(
    el('div', { class: 'ac-signed-in' }, [chainBanner, addressPanel, balancePanel, moveGrid, keysPanel])
  );

  updateBalanceDisplay();
  renderSpendingKeys(keyStatus);
  syncWriteControls();
}

/* ============================================================
 * Connect & single personal_sign sign-in flow
 * ============================================================ */

async function connectAndSignIn() {
  if (authInFlight) return;
  authInFlight = true;
  setGlobalStatus('');

  try {
    let address = wallet.address;
    if (!address || !getProvider()) {
      address = await openConnectPanel();
    }
    if (!address || !ADDRESS_RE.test(address)) {
      return;
    }

    const nonceHex = generateNonceHex();
    const iso = new Date().toISOString();
    const message = buildSignInMessage(address, nonceHex, iso);
    const signRes = await personalSign(message);

    if (signRes.error || !signRes.result) {
      sessionAddress = null;
      sessionSignature = null;
      setGlobalStatus('Sign-in was cancelled. You are still signed out.');
      renderAccountView();
      return;
    }

    sessionAddress = address;
    sessionSignature = signRes.result;
    lastKnownChainId = wallet.chainId;
    setGlobalStatus('');
    renderAccountView();
    await refreshBalance();
  } finally {
    authInFlight = false;
  }
}

function initAccountPage() {
  const connectBtn = qs('#account-connect-btn');
  if (connectBtn) {
    connectBtn.addEventListener('click', connectAndSignIn);
  }

  // Header [data-connect-wallet] buttons are owned by js/wallet.js: they open the
  // wallet picker or the connected menu and never ask for a signature.

  wallet.subscribe((state) => {
    if (!state.address) {
      if (sessionAddress || sessionSignature) {
        sessionAddress = null;
        sessionSignature = null;
        currentBalanceWei = null;
        balanceFailed = false;
        setGlobalStatus('');
      }
      renderAccountView();
      return;
    }

    if (sessionAddress && state.address.toLowerCase() !== sessionAddress.toLowerCase()) {
      sessionAddress = null;
      sessionSignature = null;
      currentBalanceWei = null;
      balanceFailed = false;
      setGlobalStatus('Wallet account changed. Sign in again to view this account.');
      renderAccountView();
      return;
    }

    if (isSignedIn()) {
      if (state.chainId !== lastKnownChainId) {
        lastKnownChainId = state.chainId;
        refreshBalance();
      }
      syncWriteControls();
    } else {
      renderAccountView();
    }
  });

  renderAccountView();
}

// Reference REGISTRY constant cleanly to preserve both named contract exports
export const CONTRACTS = Object.freeze({ PAYMENTS, REGISTRY });

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  initAccountPage();
}
