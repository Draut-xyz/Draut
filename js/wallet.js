/**
 * Draut wallet layer for Robinhood Chain (id 4663 / 0x1237).
 * Plain ES module — no wallet library, no CDN loaded at startup.
 *
 * Hard rules:
 * - No private key, seed phrase, or mnemonic fields anywhere.
 * - Nothing may call eth_sendTransaction without going through confirmSend().
 * - Never requests a token approval.
 * - BigInt only for amount maths.
 * - Never surfaces raw RPC error strings to the person.
 * - Wallet connections are always user-initiated; never auto-connect on load.
 */

import { el, copyButton, toast } from './ui.js';
import { WALLET_LOGOS } from './wallet-logos.js';

const WALLETCONNECT_PROJECT_ID = "10e1534b4ca2da97d9ae740d9613e2c4";

export const CHAIN_ID = 4663;
export const CHAIN_ID_HEX = '0x1237';
export const CHAIN_NAME = 'Robinhood Chain';
export const RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';
export const NATIVE_CURRENCY = Object.freeze({
  name: 'Ether',
  symbol: 'ETH',
  decimals: 18,
});

const WALLET_STORAGE_KEY = 'draut.wallet';
const EXPLORER_ADDRESS_BASE = 'https://robinhoodchain.blockscout.com/address/';
const PENDING_REQUEST_ERROR =
  'A request is already open in your wallet. Open your wallet window to finish it.';

/**
 * Wallet-session keys this app writes (exact keys, and prefixes written by the
 * optional WalletConnect / AppKit flow). Reports, history and spending keys are
 * never touched.
 */
const WALLET_SESSION_KEYS = Object.freeze([WALLET_STORAGE_KEY]);
const WALLET_SESSION_PREFIXES = Object.freeze(['@appkit/', '@w3m/', 'wc@2:', 'W3M_']);
/*
 * The wallets always listed in the picker, in this fixed order. Each row shows
 * whether that wallet is installed in this browser. Any other EIP-6963 or
 * injected wallet the person has is listed after these.
 * rdns sources: Rabby "io.rabby" (rabby.io/docs/integrating-rabby-wallet),
 * Trust "com.trustwallet.app" (developer.trustwallet.com browser-extension/evm),
 * Phantom "app.phantom" and Brave "com.brave.wallet". MetaMask "io.metamask",
 * Coinbase "com.coinbase.wallet" and OKX "com.okex.wallet" are the values used
 * by wagmi / ethers / RainbowKit; their own docs do not print them, so a name
 * alias match is kept as a fallback.
 * Install links point only at each wallet's own domain.
 */
const WALLET_CATALOGUE = Object.freeze([
  Object.freeze({
    id: 'metamask',
    name: 'MetaMask',
    url: 'https://metamask.io/download/',
    rdns: ['io.metamask', 'io.metamask.flask', 'io.metamask.mmi'],
    aliases: ['metamask'],
    logo: WALLET_LOGOS.metamask,
  }),
  Object.freeze({
    id: 'coinbase',
    name: 'Coinbase Wallet',
    url: 'https://wallet.coinbase.com',
    rdns: ['com.coinbase.wallet', 'com.coinbase.wallet.extension'],
    aliases: ['coinbase'],
    logo: WALLET_LOGOS.coinbase,
  }),
  Object.freeze({
    id: 'trust',
    name: 'Trust Wallet',
    url: 'https://trustwallet.com/download',
    rdns: ['com.trustwallet.app'],
    aliases: ['trust wallet', 'trust'],
    logo: WALLET_LOGOS.trust,
  }),
  Object.freeze({
    id: 'okx',
    name: 'OKX Wallet',
    url: 'https://web3.okx.com/download',
    rdns: ['com.okex.wallet', 'com.okx.wallet'],
    aliases: ['okx', 'okex'],
    logo: WALLET_LOGOS.okx,
  }),
  Object.freeze({
    id: 'rabby',
    name: 'Rabby',
    url: 'https://rabby.io',
    rdns: ['io.rabby'],
    aliases: ['rabby'],
    logo: WALLET_LOGOS.rabby,
  }),
  Object.freeze({
    id: 'phantom',
    name: 'Phantom',
    url: 'https://phantom.app/download',
    rdns: ['app.phantom'],
    aliases: ['phantom'],
    logo: WALLET_LOGOS.phantom,
  }),
  Object.freeze({
    id: 'brave',
    name: 'Brave Wallet',
    url: 'https://brave.com/wallet/',
    rdns: ['com.brave.wallet'],
    aliases: ['brave wallet', 'brave'],
    logo: WALLET_LOGOS.brave,
  }),
]);

/** Bundled logos for wallets that are not in the fixed list but are common. */
const EXTRA_LOGOS_BY_RDNS = Object.freeze({
  'app.backpack': WALLET_LOGOS.backpack,
});

/** Official bundled logo for a wallet rdns, or '' if none is bundled. */
function logoForRdns(rdns) {
  const key = String(rdns || '').toLowerCase();
  if (!key) return '';
  const cat = WALLET_CATALOGUE.find((c) => c.rdns.includes(key));
  return cat ? cat.logo : EXTRA_LOGOS_BY_RDNS[key] || '';
}

const RPC_TIMEOUT_MS = 12_000;
const RPC_RETRY_DELAY_MS = 600;
const WEI_PER_ETH = 10n ** 18n;
const MAX_UINT160 = (1n << 160n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

/* ============================================================
 * Pure helpers (BigInt maths, error mapping, typed-data decode)
 * ============================================================ */

/**
 * Parse a chain ID (hex string, decimal string, number, or bigint) to an integer.
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseChainId(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'bigint' && raw > 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(raw);
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    try {
      const val = BigInt(s);
      if (val > 0n && val <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(val);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Parse a non-negative integer amount strictly as BigInt.
 * Accepts bigint, decimal string, or 0x-prefixed hex string.
 * @param {bigint | string | number | null | undefined} value
 * @returns {bigint | null}
 */
export function toBigIntAmount(value) {
  if (value === null || value === undefined || value === '') return 0n;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0n;
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
    if (/^[0-9]+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return null;
}

/**
 * Format a BigInt integer with thousands commas (no Number conversion).
 * @param {bigint} value
 * @returns {string}
 */
export function formatBigIntGrouped(value) {
  const str = value.toString();
  return str.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Format wei to ETH string using BigInt division only.
 * @param {bigint | string | number} weiInput
 * @returns {string}
 */
export function formatWeiToEth(weiInput) {
  const wei = toBigIntAmount(weiInput);
  if (wei === null) return '0';
  const whole = wei / WEI_PER_ETH;
  const frac = wei % WEI_PER_ETH;
  if (frac === 0n) return formatBigIntGrouped(whole);
  const fracStr = frac.toString().padStart(18, '0').replace(/0+$/, '');
  return `${formatBigIntGrouped(whole)}.${fracStr}`;
}

/**
 * Map any wallet/RPC error into a calm, plain human sentence.
 * Raw RPC error strings are never returned.
 * @param {unknown} err
 * @returns {string}
 */
export function humanizeError(err) {
  const obj = err && typeof err === 'object' ? /** @type {Record<string, unknown>} */ (err) : null;
  const name = obj && typeof obj.name === 'string' ? obj.name : '';
  const code = obj ? obj.code : undefined;

  if (name === 'AbortError') {
    return 'The network request timed out. Please try again.';
  }
  if (code === 4001 || code === 'ACTION_REJECTED') {
    return 'You cancelled the request in your wallet.';
  }
  if (code === 4100) {
    return 'Your wallet has not given permission for that action.';
  }
  if (code === 4200) {
    return 'Your wallet does not support this type of request.';
  }
  if (code === 4900) {
    return 'Your wallet is disconnected from the network.';
  }
  if (code === 4901) {
    return 'Your wallet is not connected to Robinhood Chain.';
  }
  if (code === 4902) {
    return 'Robinhood Chain has not been added to your wallet yet.';
  }
  const msg = obj && typeof obj.message === 'string' ? obj.message : '';
  if (
    code === -32002 ||
    /already pending|request.*pending|pending.*request/i.test(msg)
  ) {
    return PENDING_REQUEST_ERROR;
  }
  if (code === -32602) {
    return 'The request details were not accepted by your wallet.';
  }
  if (code === -32700 || code === -32600) {
    return 'The request could not be read by your wallet.';
  }
  if (code === -32603) {
    return 'The wallet or network could not complete the request.';
  }
  if (code === 429) {
    return 'The network is busy right now. Please wait a moment and try again.';
  }
  if (code === 503) {
    return 'The Robinhood Chain node is temporarily unavailable. Please try again shortly.';
  }
  return 'The request could not be completed. Please try again.';
}

function isUserRejection(err) {
  if (!err || typeof err !== 'object') return false;
  const code = /** @type {Record<string, unknown>} */ (err).code;
  return code === 4001 || code === 'ACTION_REJECTED';
}

function isPendingRequestError(err) {
  if (!err || typeof err !== 'object') return false;
  const rec = /** @type {Record<string, unknown>} */ (err);
  const code = rec.code;
  const msg = typeof rec.message === 'string' ? rec.message : '';
  return code === -32002 || /already pending|request.*pending|pending.*request/i.test(msg);
}

function shortAddress(address) {
  const s = String(address || '');
  if (s.length <= 12) return s;
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function networkLabel(chainId) {
  if (chainId === CHAIN_ID) return `${CHAIN_NAME} (${CHAIN_ID})`;
  if (typeof chainId === 'number' && Number.isInteger(chainId)) return `Chain ${chainId}`;
  return 'Unknown network';
}

/**
 * Remember the wallet the person picked, so moving between Draut pages keeps
 * the same wallet. Only the wallet identity is stored, never an address.
 * Cleared on Disconnect.
 */
function rememberWallet(entry) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      WALLET_STORAGE_KEY,
      JSON.stringify({
        id: String(entry.id || ''),
        rdns: String(entry.rdns || ''),
        name: String(entry.name || ''),
      })
    );
  } catch {
    // Ignore storage errors in private browsing.
  }
}

function readRememberedWallet() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(WALLET_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && (parsed.rdns || parsed.id) ? parsed : null;
  } catch {
    return null;
  }
}

/** Remove only this app's wallet-session keys from localStorage and sessionStorage. */
function forgetWallet() {
  if (typeof window === 'undefined') return;
  for (const storeName of ['localStorage', 'sessionStorage']) {
    try {
      const store = window[storeName];
      if (!store) continue;
      for (const key of WALLET_SESSION_KEYS) store.removeItem(key);
      const doomed = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key && WALLET_SESSION_PREFIXES.some((p) => key.startsWith(p))) doomed.push(key);
      }
      for (const key of doomed) store.removeItem(key);
    } catch {
      // Ignore storage errors.
    }
  }
}

/**
 * Format a unix timestamp (in seconds) as a readable UTC date string.
 * @param {unknown} raw
 * @returns {string}
 */
function formatExpiry(raw) {
  const num = toBigIntAmount(/** @type {bigint | string | number | null} */ (raw));
  if (num === null || num === 0n) return 'No expiry stated in this message';
  if (num >= MAX_UINT256 / 2n || num >= 253402300799n) {
    return 'Effectively never expires (open-ended date)';
  }
  const ms = Number(num) * 1000;
  if (!Number.isFinite(ms)) return 'Open-ended or unreadable date';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return 'Open-ended or unreadable date';
  return `${date.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

/**
 * Format a token allowance or value in plain words using BigInt only.
 * @param {unknown} raw
 * @returns {string}
 */
function formatAllowanceAmount(raw) {
  const amount = toBigIntAmount(/** @type {bigint | string | number | null} */ (raw));
  if (amount === null) return 'Not specified in this message';
  if (amount >= MAX_UINT256) return 'Unlimited (maximum possible amount)';
  if (amount >= MAX_UINT160) return 'Unlimited for Permit2 (maximum possible amount)';
  if (amount === 0n) return '0 (removes allowance)';
  return `${formatBigIntGrouped(amount)} base units`;
}

/**
 * Decode an EIP-712 typed-data payload into plain words for human review.
 * Always reports who can spend, how much at most, and until when.
 * @param {Record<string, unknown> | string} typedData
 * @returns {{
 *   parsed: Record<string, unknown> | null,
 *   primaryType: string,
 *   domainName: string,
 *   domainChainId: number | null,
 *   verifyingContract: string,
 *   spender: string,
 *   amount: string,
 *   until: string,
 * }}
 */
export function decodeTypedDataForReview(typedData) {
  let parsed = null;
  if (typeof typedData === 'string') {
    try {
      const obj = JSON.parse(typedData);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
    } catch {
      parsed = null;
    }
  } else if (typedData && typeof typedData === 'object' && !Array.isArray(typedData)) {
    parsed = /** @type {Record<string, unknown>} */ (typedData);
  }

  if (!parsed) {
    return {
      parsed: null,
      primaryType: 'Typed message',
      domainName: 'Unknown contract',
      domainChainId: null,
      verifyingContract: '',
      spender: 'Not specified in this message',
      amount: 'Not specified in this message',
      until: 'No expiry stated in this message',
    };
  }

  const domain =
    parsed.domain && typeof parsed.domain === 'object'
      ? /** @type {Record<string, unknown>} */ (parsed.domain)
      : {};
  const msg =
    parsed.message && typeof parsed.message === 'object'
      ? /** @type {Record<string, unknown>} */ (parsed.message)
      : {};
  const details =
    msg.details && typeof msg.details === 'object'
      ? /** @type {Record<string, unknown>} */ (msg.details)
      : null;

  const primaryType = typeof parsed.primaryType === 'string' ? parsed.primaryType : 'Typed message';
  const domainName = typeof domain.name === 'string' && domain.name ? domain.name : 'Unnamed contract';
  const domainChainId = parseChainId(domain.chainId);
  const verifyingContract =
    typeof domain.verifyingContract === 'string' ? domain.verifyingContract : '';

  let spenderRaw =
    msg.spender ??
    msg.operator ??
    msg.recipient ??
    msg.to ??
    msg.delegate ??
    (details ? details.spender : undefined);
  const spender =
    typeof spenderRaw === 'string' && spenderRaw.trim()
      ? spenderRaw.trim()
      : verifyingContract || 'Not specified in this message';

  let amountRaw = details ? details.amount : msg.value ?? msg.amount ?? msg.allowed;
  let amount = 'Not specified in this message';
  if (amountRaw === true) {
    amount = 'All tokens in this collection (operator access)';
  } else if (amountRaw === false) {
    amount = 'None (revokes access)';
  } else if (amountRaw !== undefined && amountRaw !== null && amountRaw !== '') {
    amount = formatAllowanceAmount(amountRaw);
  } else if (Array.isArray(msg.details) && msg.details.length > 0) {
    amount = `${msg.details.length} token allowance(s) listed in this batch`;
  }

  const expiryRaw =
    (details ? details.expiration : undefined) ??
    msg.expiration ??
    msg.deadline ??
    msg.sigDeadline ??
    msg.validBefore;
  const until =
    expiryRaw !== undefined && expiryRaw !== null && expiryRaw !== ''
      ? formatExpiry(expiryRaw)
      : 'No expiry stated in this message';

  return {
    parsed,
    primaryType,
    domainName,
    domainChainId,
    verifyingContract,
    spender,
    amount,
    until,
  };
}

/* ============================================================
 * Wallet state & subscriptions (no polling)
 * ============================================================ */

const subscribers = new Set();
let attachedProvider = null;
/**
 * Bumped on every connect and disconnect. A silent restore that started
 * before the person acted checks this and gives up, so a late wallet answer
 * can never undo a Disconnect or replace a wallet the person just picked.
 */
let connectionSeq = 0;

function notifySubscribers() {
  const snapshot = {
    provider: wallet.provider,
    address: wallet.address,
    chainId: wallet.chainId,
    name: wallet.name,
    icon: wallet.icon,
  };
  for (const fn of subscribers) {
    try {
      fn(snapshot);
    } catch {
      // Never let a subscriber exception break wallet state updates.
    }
  }
  syncHeaderWalletButtons();
}

/**
 * Clear all in-memory wallet state and listeners, and update every view at once.
 * @param {{ forget?: boolean }} [opts]
 */
function resetWalletState({ forget = true } = {}) {
  connectionSeq += 1;
  detachProviderListeners();
  if (forget) forgetWallet();
  closeConnectedMenu(false);
  wallet.provider = null;
  wallet.address = null;
  wallet.chainId = null;
  wallet.name = null;
  wallet.icon = '';
  wallet.rdns = '';
  wallet.kind = '';
  notifySubscribers();
}

/** Make a provider the selected one. Old listeners are always removed first. */
function setConnectedWallet({ provider, address, chainId, name, icon, rdns = '', kind = 'injected' }) {
  connectionSeq += 1;
  attachProviderListeners(provider);
  wallet.provider = provider;
  wallet.address = address;
  wallet.chainId = chainId;
  wallet.name = name || 'Wallet';
  wallet.icon = safeIcon(icon);
  wallet.rdns = rdns || '';
  wallet.kind = kind;
  notifySubscribers();
}

function handleAccountsChanged(accounts) {
  const next = Array.isArray(accounts) && accounts.length > 0 ? String(accounts[0]) : null;
  if (!next) {
    resetWalletState({ forget: true });
    return;
  }
  wallet.address = next;
  notifySubscribers();
}

function handleChainChanged(chainIdHex) {
  wallet.chainId = parseChainId(chainIdHex);
  notifySubscribers();
}

function handleDisconnect() {
  resetWalletState({ forget: true });
}

function detachProviderListeners() {
  if (!attachedProvider) return;
  const p = attachedProvider;
  attachedProvider = null;
  const off =
    typeof p.removeListener === 'function'
      ? p.removeListener.bind(p)
      : typeof p.off === 'function'
        ? p.off.bind(p)
        : null;
  if (!off) return;
  try {
    off('accountsChanged', handleAccountsChanged);
    off('chainChanged', handleChainChanged);
    off('disconnect', handleDisconnect);
  } catch {
    // Ignore providers with broken listener APIs.
  }
}

function attachProviderListeners(provider) {
  if (attachedProvider === provider) return;
  detachProviderListeners();
  if (provider && typeof provider.on === 'function') {
    provider.on('accountsChanged', handleAccountsChanged);
    provider.on('chainChanged', handleChainChanged);
    provider.on('disconnect', handleDisconnect);
    attachedProvider = provider;
  }
}

export const wallet = {
  /** @type {any} */
  provider: null,
  /** @type {string | null} */
  address: null,
  /** @type {number | null} */
  chainId: null,
  /** @type {string | null} */
  name: null,
  /** @type {string} */
  icon: '',
  /** @type {string} */
  rdns: '',
  /** @type {'' | 'injected' | 'walletconnect'} */
  kind: '',

  /**
   * Subscribe to wallet state changes. Returns an unsubscribe function.
   * @param {(state: { provider: any, address: string | null, chainId: number | null, name: string | null, icon: string }) => void} fn
   * @returns {() => void}
   */
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    subscribers.add(fn);
    return () => {
      subscribers.delete(fn);
    };
  },
};

/**
 * The one shared getter for the provider the person picked.
 * Every account read, payment and contract call goes through this; nothing in
 * Draut reads window.ethereum directly except provider discovery below.
 * @returns {any | null}
 */
export function getProvider() {
  return wallet.provider && typeof wallet.provider.request === 'function' ? wallet.provider : null;
}

/**
 * Disconnect: reset Draut immediately (no reload, no waiting on the wallet),
 * then ask the wallet to revoke permissions in the background. Never claims
 * the wallet itself forgot the site.
 * @returns {Promise<void>} resolves once the background revoke attempt settles
 */
export function disconnect() {
  const prevProvider = wallet.provider;
  const prevKind = wallet.kind;

  resetWalletState({ forget: true });

  if (!prevProvider || typeof prevProvider.request !== 'function') {
    return Promise.resolve();
  }

  return (async () => {
    try {
      await prevProvider.request({
        method: 'wallet_revokePermissions',
        params: [{ eth_accounts: {} }],
      });
    } catch {
      // Wallet may not support wallet_revokePermissions; Draut is already reset.
    }
    if (prevKind === 'walletconnect' && typeof prevProvider.disconnect === 'function') {
      try {
        await prevProvider.disconnect();
      } catch {
        // Ignore WalletConnect session teardown errors.
      }
    }
  })();
}

/* ============================================================
 * EIP-6963 provider discovery (window.ethereum fallback only)
 * ============================================================ */

const announcedProviders = new Map();
let discoveryListenerBound = false;

/** Only accept image data URIs announced by the wallet (EIP-6963 requires a data URI). */
function safeIcon(icon) {
  const s = typeof icon === 'string' ? icon.trim() : '';
  return /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml)[;,]/i.test(s) ? s : '';
}

function ensureDiscoveryListener() {
  if (discoveryListenerBound || typeof window === 'undefined') return;
  discoveryListenerBound = true;

  window.addEventListener('eip6963:announceProvider', (event) => {
    const detail = event && 'detail' in event ? event.detail : null;
    if (!detail || !detail.provider || !detail.info) return;
    if (typeof detail.provider.request !== 'function') return;
    const rdns = typeof detail.info.rdns === 'string' ? detail.info.rdns.trim() : '';
    // Key by rdns so a re-announcement never duplicates a wallet.
    const key = String(rdns || detail.info.uuid || detail.info.name || announcedProviders.size);
    // First announcement wins: a later provider claiming the same rdns cannot
    // take over a wallet that is already listed.
    if (announcedProviders.has(key)) return;
    const entry = {
      id: key,
      name: String(detail.info.name || 'Browser wallet').trim(),
      icon: safeIcon(detail.info.icon),
      rdns,
      provider: detail.provider,
    };
    announcedProviders.set(key, entry);
    // A wallet that announces late may be the one the person picked earlier.
    restoreRememberedWallet();
  });
}

let requestingProviders = false;

function requestProviders() {
  if (typeof window === 'undefined') return;
  ensureDiscoveryListener();
  // Wallets answer synchronously; guard against re-entry from the announce handler.
  if (requestingProviders) return;
  requestingProviders = true;
  try {
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  } catch {
    // Ignore environments without Event constructor support.
  } finally {
    requestingProviders = false;
  }
}

/**
 * Best-effort identity for a legacy (non EIP-6963) provider from its flags.
 * Many wallets also set isMetaMask for compatibility, so specific flags are
 * checked first and isMetaMask last.
 */
function providerIdentity(provider, fallbackName = 'Browser wallet') {
  const p = /** @type {any} */ (provider || {});
  if (p.isBackpack) return { name: 'Backpack', rdns: 'app.backpack' };
  const isRabby = Boolean(p.isRabby);
  const isCoinbase = Boolean(p.isCoinbaseWallet || p.isCoinbaseWalletExtension);
  const isOkx = Boolean(p.isOkxWallet || p.isOKExWallet);
  const isTrust = Boolean(p.isTrust || p.isTrustWallet);
  const isPhantom = Boolean(p.isPhantom);
  const isBrave = Boolean(p.isBraveWallet);
  const isMetaMask = Boolean(p.isMetaMask);

  if (isRabby) return { name: 'Rabby', rdns: 'io.rabby' };
  if (isCoinbase) return { name: 'Coinbase Wallet', rdns: 'com.coinbase.wallet' };
  if (isOkx) return { name: 'OKX Wallet', rdns: 'com.okex.wallet' };
  if (isTrust) return { name: 'Trust Wallet', rdns: 'com.trustwallet.app' };
  if (isPhantom) return { name: 'Phantom', rdns: 'app.phantom' };
  if (isBrave) return { name: 'Brave Wallet', rdns: 'com.brave.wallet' };
  if (isMetaMask) return { name: 'MetaMask', rdns: 'io.metamask' };
  return { name: fallbackName, rdns: '' };
}

/**
 * Discover every injected wallet, not only the one that happened to win
 * window.ethereum. EIP-6963 announcements are merged with legacy
 * window.ethereum.providers arrays and a few well-known extension globals.
 * @param {{ request?: boolean }} [opts] request=false reads what is already known.
 */
function discoverProviders({ request = true } = {}) {
  if (typeof window === 'undefined') return [];
  if (request) requestProviders();

  const found = [];
  const seenProviders = new Set();
  const seenRdns = new Set();
  const seenNames = new Set();
  const norm = (value) => String(value || '').trim().toLowerCase();

  // One row per wallet: the same provider object, rdns or display name is
  // never listed twice.
  function add({ provider, name, rdns, icon, id }) {
    if (!provider || typeof provider.request !== 'function') return;
    const rdnsKey = norm(rdns);
    const nameKey = norm(name);
    if (seenProviders.has(provider)) return;
    if (rdnsKey && seenRdns.has(rdnsKey)) return;
    if (nameKey && seenNames.has(nameKey)) return;
    seenProviders.add(provider);
    if (rdnsKey) seenRdns.add(rdnsKey);
    if (nameKey) seenNames.add(nameKey);
    found.push({
      id: String(id || rdns || `injected-${found.length}`),
      name: String(name || 'Browser wallet'),
      // The wallet's own EIP-6963 icon first, then the bundled official logo.
      icon: safeIcon(icon) || logoForRdns(rdns),
      rdns: String(rdns || ''),
      provider,
    });
  }

  // 1. EIP-6963. Each wallet announces its own name, rdns and icon, which are
  //    used as-is. Provider flags are ignored here: wallets such as Phantom and
  //    Backpack set isMetaMask for compatibility, which used to rename them to
  //    "MetaMask" and list MetaMask twice. Known rdns go first so a look-alike
  //    entry with the same name never replaces the real wallet.
  const announced = Array.from(announcedProviders.values());
  const known = announced.filter((e) => logoForRdns(e.rdns));
  const other = announced.filter((e) => !logoForRdns(e.rdns));
  for (const entry of [...known, ...other]) add(entry);
  const anyAnnounced = found.length > 0;

  // 2. Legacy injection, for wallets that do not support EIP-6963.
  const w = /** @type {any} */ (window);
  const legacy = [
    { provider: w.rabby, name: 'Rabby', rdns: 'io.rabby' },
    { provider: w.coinbaseWalletExtension, name: 'Coinbase Wallet', rdns: 'com.coinbase.wallet' },
    { provider: w.okxwallet, name: 'OKX Wallet', rdns: 'com.okex.wallet' },
    { provider: w.trustwallet, name: 'Trust Wallet', rdns: 'com.trustwallet.app' },
    { provider: w.phantom && w.phantom.ethereum, name: 'Phantom', rdns: 'app.phantom' },
    { provider: w.brave && w.brave.ethereum, name: 'Brave Wallet', rdns: 'com.brave.wallet' },
  ];
  const eth = w.ethereum;
  if (eth && Array.isArray(eth.providers)) {
    for (const p of eth.providers) legacy.push({ provider: p, name: '', rdns: '' });
  }
  if (eth) legacy.push({ provider: eth, name: '', rdns: '' });

  legacy.forEach((item, i) => {
    if (!item.provider) return;
    const identity = providerIdentity(item.provider);
    const rdns = item.rdns || identity.rdns;
    const name = item.name || identity.name;
    // Once any wallet has announced itself, a legacy provider that only says
    // "MetaMask" (or nothing) is one of those wallets seen through
    // window.ethereum. Listing it again is what produced duplicate rows.
    if (anyAnnounced && (!rdns || rdns === 'io.metamask')) return;
    add({ provider: item.provider, name, rdns, icon: '', id: rdns || `window-ethereum-${i}` });
  });

  return found;
}

function matchesCatalogueEntry(providerEntry, catEntry) {
  const pRdns = String(providerEntry.rdns || '').toLowerCase();
  const pName = String(providerEntry.name || '').toLowerCase();
  if (pRdns && catEntry.rdns.some((r) => pRdns === r)) {
    return true;
  }
  if (!pRdns && pName && catEntry.aliases.some((alias) => pName.includes(alias))) {
    return true;
  }
  return false;
}

/**
 * One row per catalogue wallet in fixed order (installed or not), followed by
 * any other wallet found in this browser.
 */
function buildWalletList(providers) {
  const used = new Set();
  const rows = [];

  for (const cat of WALLET_CATALOGUE) {
    const match = providers.find((p) => !used.has(p.id) && matchesCatalogueEntry(p, cat));
    if (match) {
      used.add(match.id);
      rows.push({
        id: match.id,
        name: cat.name,
        icon: safeIcon(match.icon) || cat.logo,
        rdns: match.rdns || '',
        provider: match.provider,
        detected: true,
        url: cat.url,
      });
    } else {
      rows.push({
        id: cat.id,
        name: cat.name,
        icon: cat.logo,
        rdns: '',
        provider: null,
        detected: false,
        url: cat.url,
      });
    }
  }

  for (const extra of providers) {
    if (!used.has(extra.id)) {
      rows.push({
        id: extra.id,
        name: extra.name,
        icon: safeIcon(extra.icon),
        rdns: extra.rdns || '',
        provider: extra.provider,
        detected: true,
        extra: true,
        url: '',
      });
    }
  }

  return rows;
}

/* ------------------------------------------------------------
 * Keep the picked wallet when moving between pages.
 * - Only the wallet the person explicitly picked is restored.
 * - Uses eth_accounts only: it never opens a wallet prompt and never falls
 *   back to window.ethereum or another wallet.
 * - Nothing is restored after Disconnect (the remembered wallet is cleared).
 * ------------------------------------------------------------ */

/** 'idle' until a restore is attempted, 'running' while waiting on the wallet, then 'done'. */
let restoreState = 'idle';

function matchesRemembered(entry, remembered) {
  const rRdns = String(remembered.rdns || '').toLowerCase();
  if (rRdns) return String(entry.rdns || '').toLowerCase() === rRdns;
  return Boolean(remembered.id) && String(entry.id || '') === String(remembered.id);
}

async function restoreRememberedWallet() {
  if (restoreState !== 'idle' || wallet.address) return;
  const remembered = readRememberedWallet();
  if (!remembered) {
    restoreState = 'done';
    return;
  }

  const entry = discoverProviders({ request: false }).find((p) => matchesRemembered(p, remembered));
  // The wallet has not injected itself yet; a later announcement retries.
  if (!entry) return;

  restoreState = 'running';
  const seq = connectionSeq;
  try {
    const accounts = await entry.provider.request({ method: 'eth_accounts' });
    if (seq !== connectionSeq || wallet.address) return;
    const address = Array.isArray(accounts) && accounts.length > 0 ? String(accounts[0]) : null;
    if (!address) {
      // The wallet no longer lets Draut see an account (for example the site
      // was removed in the wallet). Forget it so the default state shows.
      forgetWallet();
      return;
    }

    let chainId = null;
    try {
      chainId = parseChainId(await entry.provider.request({ method: 'eth_chainId' }));
    } catch {
      chainId = null;
    }
    if (seq !== connectionSeq || wallet.address || !readRememberedWallet()) return;

    setConnectedWallet({
      provider: entry.provider,
      address,
      chainId,
      name: entry.name,
      icon: entry.icon,
      rdns: entry.rdns,
    });
  } catch {
    // Silent: a restore must never prompt or show an error on page load.
  } finally {
    restoreState = 'done';
  }
}

/** Stop any pending restore once the person opens the picker themselves. */
function cancelPendingRestore() {
  if (restoreState === 'idle') restoreState = 'done';
}

/* ------------------------------------------------------------
 * Header buttons: wallet.js is the only owner of [data-connect-wallet].
 * ------------------------------------------------------------ */

let headerBindingDone = false;

function bindHeaderWalletButtons() {
  if (headerBindingDone || typeof document === 'undefined') return;
  headerBindingDone = true;
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const btn = target ? target.closest('[data-connect-wallet]') : null;
    if (!(btn instanceof HTMLElement)) return;
    event.preventDefault();
    openConnectPanel(btn);
  });
  syncHeaderWalletButtons();
}

if (typeof window !== 'undefined') {
  requestProviders();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindHeaderWalletButtons, { once: true });
  } else {
    bindHeaderWalletButtons();
  }

  // Restore the wallet picked on an earlier page (eth_accounts only, no prompt).
  restoreRememberedWallet();
  // Legacy wallets that inject window.ethereum late.
  window.addEventListener('ethereum#initialized', () => restoreRememberedWallet(), { once: true });
  setTimeout(() => restoreRememberedWallet(), 600);

  // Disconnect in one tab resets every other open Draut tab.
  window.addEventListener('storage', (event) => {
    if (event.key !== WALLET_STORAGE_KEY && event.key !== null) return;
    if (wallet.address && wallet.kind === 'injected' && !readRememberedWallet()) {
      resetWalletState({ forget: false });
    }
  });
}

/* ============================================================
 * Scoped modal styles (strictly the nine Draut tokens)
 * ============================================================ */

function ensureWalletStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('draut-wallet-styles')) return;

  const style = document.createElement('style');
  style.id = 'draut-wallet-styles';
  style.textContent = `
    .dw-backdrop {
      position: fixed;
      inset: 0;
      z-index: 90;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background-color: var(--ink-faint);
      backdrop-filter: blur(3px);
      -webkit-backdrop-filter: blur(3px);
    }
    .dw-panel {
      width: 100%;
      max-width: 480px;
      max-height: calc(100vh - 40px);
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 18px;
      box-shadow: 0 24px 80px var(--ink-faint);
    }
    .dw-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    .dw-title {
      margin: 0;
      font-family: var(--font-sans);
      font-size: 20px;
      font-weight: 600;
      line-height: 1.25;
      letter-spacing: -0.015em;
      color: var(--ink);
    }
    .dw-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background-color: transparent;
      color: var(--ink-dim);
      font-family: var(--font-mono);
      font-size: 14px;
      line-height: 1;
      flex-shrink: 0;
      transition: opacity 160ms ease;
    }
    .dw-close:hover {
      background-color: var(--paper);
      color: var(--ink);
    }
    .dw-note {
      margin: 0;
      font-size: 14px;
      line-height: 1.5;
      color: var(--ink-dim);
    }
    .dw-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .dw-wallet-btn {
      width: 100%;
      justify-content: flex-start;
      gap: 12px;
      padding: 0 14px;
      min-height: 54px;
      height: 54px;
      text-align: left;
    }
    .dw-wallet-btn:not(:disabled):hover {
      border-color: var(--ink-faint);
    }
    .dw-wallet-btn:disabled {
      opacity: 1;
      cursor: progress;
    }
    .dw-wallet-row-text {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .dw-wallet-row-label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 500;
      line-height: 1.2;
      color: var(--ink);
    }
    .dw-wallet-row-sub {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: var(--font-sans);
      font-size: 12px;
      font-weight: 400;
      line-height: 1.2;
      color: var(--ink-dim);
    }
    .dw-wallet-row-missing {
      display: flex;
      align-items: center;
      border: 1px dashed var(--line);
      border-radius: 10px;
      background-color: var(--paper);
      text-decoration: none;
      transition: background-color 160ms ease, border-color 160ms ease;
    }
    .dw-wallet-row-missing:hover {
      background-color: var(--card);
      border-color: var(--ink-faint);
    }
    .dw-wallet-row-missing .dw-wallet-row-label {
      color: var(--ink-dim);
    }
    .dw-chip {
      flex-shrink: 0;
      padding: 3px 8px;
      border-radius: 6px;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 500;
      line-height: 1.2;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    .dw-chip-detected {
      border: 1px solid var(--ink);
      background-color: var(--card);
      color: var(--ink);
    }
    .dw-chip-connected {
      border: 1px solid var(--ink);
      background-color: var(--ink);
      color: var(--paper);
    }
    .dw-chip-install {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      border: 1px solid var(--line);
      background-color: transparent;
      color: var(--ink-dim);
    }
    .dw-wallet-icon {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      object-fit: cover;
      flex-shrink: 0;
      border: 1px solid var(--line);
      background-color: var(--card);
    }
    .dw-wallet-row-missing .dw-wallet-icon {
      opacity: 0.85;
    }
    .dw-wallet-fallback {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      border: 1px solid var(--line);
      background-color: var(--paper);
      color: var(--ink);
      font-family: var(--font-mono);
      font-size: 11px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .dw-divider {
      border: 0;
      border-top: 1px solid var(--line);
      margin: 0;
    }
    .dw-section {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .dw-section-label {
      margin: 0;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 500;
      line-height: 1.3;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--ink-dim);
    }
    .dw-header-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 44px;
    }
    .dw-pill-caret {
      display: inline-flex;
      align-items: center;
      margin-left: 2px;
      opacity: 0.78;
    }
    .dw-pill-icon {
      width: 20px;
      height: 20px;
      border-radius: 5px;
      object-fit: cover;
      flex-shrink: 0;
      background-color: var(--card);
    }
    .dw-pill-fallback {
      width: 18px;
      height: 18px;
      border-radius: 4px;
      border: 1px solid var(--line);
      background-color: var(--card);
      color: var(--ink);
      font-family: var(--font-mono);
      font-size: 10px;
      font-weight: 500;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .dw-menu-backdrop {
      position: fixed;
      inset: 0;
      z-index: 90;
      background-color: transparent;
    }
    .dw-menu-panel {
      position: fixed;
      z-index: 91;
      width: min(320px, calc(100vw - 24px));
      padding: 16px;
      border: 1px solid var(--line);
      border-radius: 12px;
      background-color: var(--card);
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 18px 50px var(--ink-faint);
    }
    .dw-menu-link {
      display: flex;
      align-items: center;
      min-height: 44px;
      padding: 0 12px;
      border: 1px solid var(--line);
      border-radius: 10px;
      background-color: transparent;
      color: var(--ink);
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 500;
      text-decoration: none;
      transition: opacity 160ms ease;
    }
    .dw-menu-link:hover {
      background-color: var(--paper);
      opacity: 0.9;
    }
    .dw-menu-disconnect {
      width: 100%;
      min-height: 44px;
      margin-top: 4px;
      justify-content: center;
    }
    .dw-menu-status {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 0;
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.4;
      color: var(--ink-dim);
    }
    .dw-status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background-color: var(--olive);
    }
    .dw-status-dot.is-wrong {
      background-color: var(--gold);
    }
    .dw-notice {
      margin: 0;
      padding: 10px 12px;
      border-left: 2px solid var(--gold);
      background-color: var(--paper);
      font-size: 13px;
      line-height: 1.45;
      color: var(--ink);
    }
    .dw-field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 12px 14px;
      border: 1px solid var(--line);
      border-radius: 10px;
      background-color: var(--paper);
    }
    .dw-field-label {
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 500;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--ink-dim);
    }
    .dw-field-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .dw-address {
      margin: 0;
      font-family: var(--font-mono);
      font-size: 13px;
      line-height: 1.45;
      color: var(--ink);
      overflow-wrap: anywhere;
      word-break: break-all;
    }
    .dw-value-main {
      margin: 0;
      font-family: var(--font-sans);
      font-size: 18px;
      font-weight: 600;
      line-height: 1.25;
      color: var(--ink);
    }
    .dw-value-sub {
      margin: 0;
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.4;
      color: var(--ink-dim);
      overflow-wrap: anywhere;
    }
    .dw-summary {
      margin: 0;
      font-size: 15px;
      line-height: 1.5;
      color: var(--ink);
    }
    .dw-error {
      margin: 0;
      padding: 10px 12px;
      border-left: 2px solid var(--gold);
      background-color: var(--paper);
      font-size: 13px;
      line-height: 1.45;
      color: var(--ink);
    }
    .dw-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 10px;
      flex-wrap: wrap;
    }
    .dw-actions .btn-primary,
    .dw-actions .btn-secondary {
      min-width: 112px;
    }
    .dw-wallet-fallback {
      border-radius: 50%;
    }
    .dw-menu-head {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .dw-menu-head-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .dw-menu-name {
      margin: 0;
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 600;
      color: var(--ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dw-menu-items {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    button.dw-menu-link {
      width: 100%;
      text-align: left;
      cursor: pointer;
    }
    .dw-menu-link:focus-visible,
    .dw-menu-disconnect:focus-visible {
      outline: 2px solid var(--gold);
      outline-offset: 2px;
    }
    @media (max-width: 440px) {
      .dw-backdrop {
        padding: 12px;
      }
      .dw-panel {
        padding: 20px;
        max-height: calc(100vh - 24px);
      }
      .dw-actions {
        flex-direction: column-reverse;
        align-items: stretch;
      }
      .dw-actions .btn-primary,
      .dw-actions .btn-secondary {
        width: 100%;
      }
    }
  `;
  document.head.appendChild(style);
}

/* ============================================================
 * Accessible focus-trapped dialog helper
 * ============================================================ */

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

let modalSeq = 0;

/**
 * Open a focus-trapped modal panel with Escape handling and focus restoration.
 * @param {{ title: string, content: Node[], initialFocus?: 'first' | HTMLElement, onClose?: () => void }} options
 */
function openModal({ title, content, initialFocus = 'first', onClose }) {
  ensureWalletStyles();

  const opener =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const prevOverflow = document.body.style.overflow;
  const titleId = `dw-title-${++modalSeq}`;
  let closed = false;

  const closeBtn = el('button', {
    type: 'button',
    class: 'dw-close',
    'aria-label': 'Close dialog',
    text: '×',
  });

  const panel = el(
    'div',
    {
      class: 'panel dw-panel',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
      tabindex: '-1',
    },
    [
      el('div', { class: 'dw-head' }, [
        el('h2', { id: titleId, class: 'dw-title', text: title }),
        closeBtn,
      ]),
      ...content,
    ]
  );

  const backdrop = el('div', { class: 'dw-backdrop' }, [panel]);

  function getFocusable() {
    return Array.from(panel.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
      (node) => node instanceof HTMLElement && node.offsetParent !== null
    );
  }

  function handleKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'Tab') {
      const items = getFocusable();
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey) {
        if (document.activeElement === first || !panel.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !panel.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  function close(skipCallback = false) {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', handleKeydown);
    backdrop.remove();
    document.body.style.overflow = prevOverflow;
    if (opener && opener.isConnected && typeof opener.focus === 'function') {
      opener.focus();
    }
    if (!skipCallback && typeof onClose === 'function') {
      onClose();
    }
  }

  closeBtn.addEventListener('click', () => close());
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) close();
  });

  document.addEventListener('keydown', handleKeydown);
  document.body.style.overflow = 'hidden';
  document.body.appendChild(backdrop);

  requestAnimationFrame(() => {
    if (closed) return;
    if (initialFocus instanceof HTMLElement && panel.contains(initialFocus) && !initialFocus.disabled) {
      initialFocus.focus();
      return;
    }
    const items = getFocusable();
    if (items.length > 0) {
      items[0].focus();
    } else {
      panel.focus();
    }
  });

  return { panel, close };
}

/* ============================================================
 * Optional lazy WalletConnect / Reown AppKit loader
 * ============================================================ */

const MOBILE_WALLET_ERROR = 'Could not reach the wallet. Try again, or use an installed wallet.';

async function connectViaQr(setError) {
  let modal = null;

  try {
    const appKitUrl = 'https://esm.sh/@reown/appkit';
    const mod = await import(/* @vite-ignore */ appKitUrl);
    const createAppKit = mod && typeof mod.createAppKit === 'function' ? mod.createAppKit : null;
    if (!createAppKit) {
      setError(MOBILE_WALLET_ERROR);
      return null;
    }

    const robinhoodNetwork = {
      id: CHAIN_ID,
      name: CHAIN_NAME,
      nativeCurrency: { ...NATIVE_CURRENCY },
      rpcUrls: {
        default: { http: [RPC_URL] },
      },
      caipNetworkId: 'eip155:4663',
      chainNamespace: 'eip155',
    };

    modal = createAppKit({
      projectId: WALLETCONNECT_PROJECT_ID,
      networks: [robinhoodNetwork],
      defaultNetwork: robinhoodNetwork,
      metadata: {
        name: 'Draut',
        description: 'Read a wallet request before you sign it on Robinhood Chain.',
        url: typeof window !== 'undefined' ? window.location.origin : 'https://draut.xyz',
        icons: [],
      },
    });

    if (modal && typeof modal.open === 'function') {
      await modal.open();
    }

    let provider =
      modal && typeof modal.getWalletProvider === 'function' ? modal.getWalletProvider() : null;

    if ((!provider || typeof provider.request !== 'function') && modal) {
      provider = await new Promise((resolve) => {
        let done = false;
        let sawOpen = false;
        let unsubProviders = null;
        let unsubState = null;

        function finish(nextProvider) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (typeof unsubProviders === 'function') {
            try {
              unsubProviders();
            } catch {
              // Ignore unsubscribe errors.
            }
          }
          if (typeof unsubState === 'function') {
            try {
              unsubState();
            } catch {
              // Ignore unsubscribe errors.
            }
          }
          resolve(nextProvider);
        }

        const timer = setTimeout(() => finish(null), 60_000);

        if (typeof modal.subscribeProviders === 'function') {
          unsubProviders = modal.subscribeProviders((state) => {
            const next = state && (state.eip155 || state['eip155']);
            if (next && typeof next.request === 'function') {
              finish(next);
            }
          });
        }

        if (typeof modal.subscribeState === 'function') {
          unsubState = modal.subscribeState((state) => {
            if (state && state.open) {
              sawOpen = true;
              return;
            }
            if (sawOpen && state && !state.open) {
              const p =
                typeof modal.getWalletProvider === 'function' ? modal.getWalletProvider() : null;
              finish(p && typeof p.request === 'function' ? p : null);
            }
          });
        }

        if (typeof modal.subscribeProviders !== 'function' && typeof modal.subscribeState !== 'function') {
          finish(null);
        }
      });
    }

    if (!provider || typeof provider.request !== 'function') {
      if (modal && typeof modal.close === 'function') {
        try {
          await modal.close();
        } catch {
          // Ignore close errors.
        }
      }
      setError(MOBILE_WALLET_ERROR);
      return null;
    }

    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    const address = Array.isArray(accounts) && accounts.length > 0 ? String(accounts[0]) : null;
    if (!address) {
      if (modal && typeof modal.close === 'function') {
        try {
          await modal.close();
        } catch {
          // Ignore close errors.
        }
      }
      setError(MOBILE_WALLET_ERROR);
      return null;
    }

    let chainId = null;
    try {
      const chainHex = await provider.request({ method: 'eth_chainId' });
      chainId = parseChainId(chainHex);
    } catch {
      chainId = null;
    }

    // WalletConnect sessions are not restored on load. Clear any legacy
    // remembered-wallet value left by older versions of Draut.
    try {
      window.localStorage.removeItem(WALLET_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
    setConnectedWallet({ provider, address, chainId, name: 'Phone wallet', icon: '', kind: 'walletconnect' });
    return address;
  } catch (err) {
    if (modal && typeof modal.close === 'function') {
      try {
        await modal.close();
      } catch {
        // Ignore close errors.
      }
    }
    if (isUserRejection(err)) {
      return null;
    }
    if (isPendingRequestError(err)) {
      setError(PENDING_REQUEST_ERROR);
      return null;
    }
    setError(MOBILE_WALLET_ERROR);
    return null;
  }
}

/* ============================================================
 * Header connected pill & menu
 * ============================================================ */

let activeConnectedMenu = null;

function closeConnectedMenu(restoreFocus = false) {
  if (!activeConnectedMenu) return;
  const { close } = activeConnectedMenu;
  activeConnectedMenu = null;
  close(restoreFocus);
}

function makeWalletIcon(src, name, imgClass, fallbackClass, size) {
  const letter = el('span', {
    class: fallbackClass,
    'aria-hidden': 'true',
    text: (name || 'W').slice(0, 1).toUpperCase(),
  });
  const icon = safeIcon(src);
  if (!icon) return letter;
  const img = el('img', { class: imgClass, src: icon, alt: '', width: size, height: size });
  img.addEventListener('error', () => img.replaceWith(letter));
  return img;
}

function makePillIcon() {
  return makeWalletIcon(wallet.icon, wallet.name, 'dw-pill-icon', 'dw-pill-fallback', '20');
}

function syncHeaderWalletButtons() {
  if (typeof document === 'undefined') return;
  const buttons = document.querySelectorAll('[data-connect-wallet]');
  for (const node of buttons) {
    if (!(node instanceof HTMLElement)) continue;
    // Remember the button's original label once, so it can always be restored.
    if (!node.hasAttribute('data-default-label')) {
      node.setAttribute('data-default-label', (node.textContent || '').trim() || 'Connect wallet');
    }
    if (wallet.address) {
      node.classList.add('dw-header-pill');
      node.setAttribute('aria-haspopup', 'menu');
      node.setAttribute('aria-expanded', activeConnectedMenu && activeConnectedMenu.opener === node ? 'true' : 'false');
      node.setAttribute(
        'title',
        `${wallet.name || 'Wallet'} · ${wallet.address}\nClick to copy, switch or disconnect`
      );
      node.setAttribute(
        'aria-label',
        `${wallet.name || 'Wallet'} connected, ${shortAddress(wallet.address)}. Open wallet menu to switch or disconnect`
      );
      node.replaceChildren(
        makePillIcon(),
        el('span', { text: shortAddress(wallet.address) }),
        el('span', { class: 'dw-pill-caret', 'aria-hidden': 'true' }, [lineIcon('chevron', 12)])
      );
    } else {
      node.classList.remove('dw-header-pill');
      node.setAttribute('aria-haspopup', 'dialog');
      node.removeAttribute('aria-expanded');
      node.removeAttribute('title');
      node.removeAttribute('aria-label');
      node.textContent = node.getAttribute('data-default-label') || 'Connect wallet';
    }
  }
}

function findAnchorButton() {
  if (typeof document === 'undefined') return null;
  if (
    document.activeElement instanceof HTMLElement &&
    document.activeElement.hasAttribute('data-connect-wallet')
  ) {
    return document.activeElement;
  }
  const all = Array.from(document.querySelectorAll('[data-connect-wallet]'));
  for (const node of all) {
    if (node instanceof HTMLElement && node.getBoundingClientRect().width > 0) {
      return node;
    }
  }
  return all[0] instanceof HTMLElement ? all[0] : null;
}

async function copyText(value) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to the textarea fallback.
    }
  }
  const textarea = el('textarea', { 'aria-hidden': 'true', tabindex: '-1' });
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  textarea.remove();
  return ok;
}

function openConnectedMenu(anchorBtn) {
  ensureWalletStyles();
  closeConnectedMenu(false);

  if (!wallet.address) return null;

  const opener = anchorBtn instanceof HTMLElement ? anchorBtn : findAnchorButton();
  const address = wallet.address;
  const explorerHref = `${EXPLORER_ADDRESS_BASE}${encodeURIComponent(address)}`;
  const menuId = `dw-menu-${++modalSeq}`;

  const copyBtn = el('button', {
    type: 'button',
    class: 'dw-menu-link',
    role: 'menuitem',
    text: 'Copy address',
    onClick: async () => {
      const ok = await copyText(address);
      copyBtn.textContent = ok ? 'Copied' : 'Could not copy';
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = 'Copy address';
      }, 1600);
    },
  });

  const explorerLink = el('a', {
    class: 'dw-menu-link',
    role: 'menuitem',
    href: explorerHref,
    target: '_blank',
    rel: 'noopener noreferrer',
    text: 'View on explorer',
  });

  const switchBtn = el('button', {
    type: 'button',
    class: 'dw-menu-link',
    role: 'menuitem',
    text: 'Switch wallet',
    onClick: () => {
      close(false);
      if (opener) opener.focus();
      showConnectPanel('');
    },
  });

  const disconnectBtn = el('button', {
    type: 'button',
    class: 'btn-primary dw-menu-disconnect',
    role: 'menuitem',
    text: 'Disconnect',
    onClick: () => {
      const name = wallet.name || 'Wallet';
      close(false);
      // Resets Draut synchronously; the wallet's revoke answer is not awaited.
      disconnect();
      if (opener && opener.isConnected) opener.focus();
      toast(`${name} disconnected from Draut.`);
    },
  });

  const items = [copyBtn, explorerLink, switchBtn, disconnectBtn];

  const menu = el(
    'div',
    {
      id: menuId,
      class: 'dw-menu-panel',
      role: 'menu',
      'aria-label': 'Wallet menu',
      tabindex: '-1',
    },
    [
      el('div', { class: 'dw-menu-head' }, [
        makeWalletIcon(wallet.icon, wallet.name, 'dw-wallet-icon', 'dw-wallet-fallback', '28'),
        el('div', { class: 'dw-menu-head-text' }, [
          el('p', { class: 'dw-menu-name', text: wallet.name || 'Wallet' }),
          el('p', { class: 'dw-value-sub', title: address, text: shortAddress(address) }),
        ]),
      ]),
      el('p', { class: 'dw-menu-status' }, [
        el('span', {
          class: `dw-status-dot${wallet.chainId === CHAIN_ID ? '' : ' is-wrong'}`,
          'aria-hidden': 'true',
        }),
        el('span', {
          text:
            wallet.chainId === CHAIN_ID
              ? `Connected · ${networkLabel(wallet.chainId)}`
              : `Connected · ${networkLabel(wallet.chainId)} (switch to ${CHAIN_NAME})`,
        }),
      ]),
      el('div', { class: 'dw-menu-items' }, items),
    ]
  );

  const backdrop = el('div', { class: 'dw-menu-backdrop' });
  let closed = false;

  function positionMenu() {
    if (!opener || opener.getBoundingClientRect().width === 0) {
      menu.style.top = '72px';
      menu.style.right = '12px';
      return;
    }
    const rect = opener.getBoundingClientRect();
    const width = Math.min(320, window.innerWidth - 24);
    let left = rect.right - width;
    if (left < 12) left = 12;
    if (left + width > window.innerWidth - 12) left = window.innerWidth - width - 12;
    const menuHeight = menu.offsetHeight || 300;
    const top = Math.min(rect.bottom + 8, window.innerHeight - menuHeight - 12);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.max(12, Math.round(top))}px`;
  }

  function focusItem(index) {
    const n = items.length;
    items[((index % n) + n) % n].focus();
  }

  function handleKeydown(event) {
    const current = items.indexOf(/** @type {any} */ (document.activeElement));
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        close(true);
        break;
      case 'ArrowDown':
        event.preventDefault();
        focusItem(current + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusItem(current < 0 ? items.length - 1 : current - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusItem(0);
        break;
      case 'End':
        event.preventDefault();
        focusItem(items.length - 1);
        break;
      case 'Tab':
        event.preventDefault();
        focusItem(event.shiftKey ? current - 1 : current + 1);
        break;
      default:
        break;
    }
  }

  function close(restoreFocus = false) {
    if (closed) return;
    closed = true;
    if (activeConnectedMenu && activeConnectedMenu.close === close) activeConnectedMenu = null;
    document.removeEventListener('keydown', handleKeydown, true);
    window.removeEventListener('resize', positionMenu);
    backdrop.remove();
    menu.remove();
    if (opener) opener.removeAttribute('aria-controls');
    syncHeaderWalletButtons();
    if (restoreFocus && opener && opener.isConnected && typeof opener.focus === 'function') {
      opener.focus();
    }
  }

  // Outside click / tap closes (the transparent backdrop covers the page).
  backdrop.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    close(true);
  });
  document.addEventListener('keydown', handleKeydown, true);
  window.addEventListener('resize', positionMenu);

  document.body.appendChild(backdrop);
  document.body.appendChild(menu);
  positionMenu();
  activeConnectedMenu = { close, opener };
  if (opener) opener.setAttribute('aria-controls', menuId);
  syncHeaderWalletButtons();

  requestAnimationFrame(() => {
    if (!closed) {
      positionMenu();
      copyBtn.focus();
    }
  });

  return close;
}

/* ============================================================
 * Connect panel (wallet picker)
 * ============================================================ */

function createRowIcon(entry) {
  return makeWalletIcon(entry.icon, entry.name, 'dw-wallet-icon', 'dw-wallet-fallback', '28');
}

function isMobileDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = String(navigator.userAgent || '');
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  // iPadOS reports a desktop UA; touch points give it away.
  return /Macintosh/.test(ua) && Number(navigator.maxTouchPoints) > 1;
}

let connectAttemptSeq = 0;

/** Small inline SVG icon (no font glyphs, so it renders the same everywhere). */
function lineIcon(kind, size = 12) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', kind === 'external' ? 'M4.5 2.5h5v5M9.5 2.5l-7 7' : 'M3 4.75l3 3 3-3');
  svg.appendChild(path);
  return svg;
}

function walletRowText(name, sub) {
  return el('span', { class: 'dw-wallet-row-text' }, [
    el('span', { class: 'dw-wallet-row-label', text: name }),
    el('span', { class: 'dw-wallet-row-sub', text: sub }),
  ]);
}

function showConnectPanel(initialNotice = '') {
  // The person is choosing a wallet now; a page-load restore must not race them.
  cancelPendingRestore();
  return new Promise((resolve) => {
    const providers = discoverProviders();
    const rows = buildWalletList(providers);
    const errorSlot = el('div');
    errorSlot.hidden = true;

    function setError(message) {
      errorSlot.textContent = '';
      if (message) {
        errorSlot.appendChild(el('p', { class: 'dw-error', role: 'alert', text: message }));
        errorSlot.hidden = false;
      } else {
        errorSlot.hidden = true;
      }
    }

    let modalRef = null;
    let settled = false;

    function finish(address) {
      if (settled) return;
      settled = true;
      resolve(address);
    }

    const walletRows = [];
    const extraRows = [];
    const detectedRows = [];
    for (const entry of rows) {
      const target = entry.extra ? extraRows : walletRows;
      if (!entry.detected) {
        target.push(
          el(
            'a',
            {
              class: 'dw-wallet-btn dw-wallet-row-missing',
              href: entry.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              'aria-label': `${entry.name}, not installed. Install from its official site (opens a new tab)`,
            },
            [
              createRowIcon(entry),
              walletRowText(entry.name, 'Not installed in this browser'),
              el('span', { class: 'dw-chip dw-chip-install' }, ['Install', lineIcon('external', 10)]),
            ]
          )
        );
        continue;
      }

      const isCurrent = Boolean(wallet.address) && wallet.provider === entry.provider;
      const idleChipText = isCurrent ? 'Connected' : 'Installed';
      const chip = el('span', {
        class: `dw-chip ${isCurrent ? 'dw-chip-connected' : 'dw-chip-detected'}`,
        text: idleChipText,
      });
      const btn = /** @type {HTMLButtonElement} */ (
        el(
          'button',
          {
            type: 'button',
            class: 'btn-secondary dw-wallet-btn',
            'aria-label': `${entry.name}, installed. Connect`,
            onClick: async () => {
              if (btn.disabled) return;
              setError('');
              const attempt = ++connectAttemptSeq;
              btn.disabled = true;
              chip.textContent = 'Check wallet…';
              try {
                // Connect through this exact provider, never window.ethereum.
                const accounts = await entry.provider.request({ method: 'eth_requestAccounts' });
                if (attempt !== connectAttemptSeq) return; // A newer pick replaced this one.
                const address =
                  Array.isArray(accounts) && accounts.length > 0 ? String(accounts[0]) : null;
                if (!address) {
                  setError('Your wallet did not return an account.');
                  return;
                }
                let chainId = null;
                try {
                  chainId = parseChainId(await entry.provider.request({ method: 'eth_chainId' }));
                } catch {
                  chainId = null;
                }
                if (attempt !== connectAttemptSeq) return;
                rememberWallet(entry);
                setConnectedWallet({
                  provider: entry.provider,
                  address,
                  chainId,
                  name: entry.name,
                  icon: entry.icon,
                  rdns: entry.rdns,
                });
                if (modalRef) modalRef.close(true);
                toast(`${entry.name} connected · ${shortAddress(address)}`);
                if (chainId !== CHAIN_ID) {
                  // Existing network-switch flow, on the selected provider.
                  await requireChain();
                }
                finish(address);
              } catch (err) {
                if (attempt !== connectAttemptSeq) return;
                if (isUserRejection(err)) {
                  // Nothing was connected; the header button stays in its default state.
                  setError('You cancelled the request in your wallet.');
                  return;
                }
                if (isPendingRequestError(err)) {
                  setError(PENDING_REQUEST_ERROR);
                  return;
                }
                setError(humanizeError(err));
              } finally {
                btn.disabled = false;
                chip.textContent = idleChipText;
              }
            },
          },
          [createRowIcon(entry), walletRowText(entry.name, 'Detected · click to connect'), chip]
        )
      );
      target.push(btn);
      detectedRows.push(btn);
    }

    const mobileSub = el('span', { class: 'dw-wallet-row-sub', text: 'WalletConnect QR code' });
    const mobileBtn = /** @type {HTMLButtonElement} */ (
      el(
        'button',
        {
          type: 'button',
          class: 'btn-secondary dw-wallet-btn',
          'aria-label': 'Scan with a phone wallet using WalletConnect',
          onClick: async () => {
            if (mobileBtn.disabled) return;
            setError('');
            ++connectAttemptSeq;
            mobileBtn.disabled = true;
            mobileSub.textContent = 'Opening QR code…';
            try {
              const address = await connectViaQr(setError);
              if (address) {
                if (modalRef) modalRef.close(true);
                toast(`Phone wallet connected · ${shortAddress(address)}`);
                finish(address);
              }
            } finally {
              mobileBtn.disabled = false;
              mobileSub.textContent = 'WalletConnect QR code';
            }
          },
        },
        [
          makeWalletIcon(WALLET_LOGOS.walletconnect, 'WalletConnect', 'dw-wallet-icon', 'dw-wallet-fallback', '28'),
          el('span', { class: 'dw-wallet-row-text' }, [
            el('span', { class: 'dw-wallet-row-label', text: 'Scan with a phone' }),
            mobileSub,
          ]),
        ]
      )
    );

    const bodyNodes = [];

    if (initialNotice) {
      bodyNodes.push(el('p', { class: 'dw-notice', role: 'status', text: initialNotice }));
    } else {
      bodyNodes.push(
        el('p', {
          class: 'dw-note',
          text:
            detectedRows.length > 0
              ? 'Pick the wallet you want to use. Nothing connects until you choose.'
              : 'No browser wallet found. Install one below, or scan with a phone wallet.',
        })
      );
    }

    if (detectedRows.length === 0 && isMobileDevice()) {
      bodyNodes.push(
        el('p', {
          class: 'dw-notice',
          text: "On a phone? Open this site in your wallet app's built-in browser to connect.",
        })
      );
    }

    bodyNodes.push(errorSlot);

    bodyNodes.push(
      el('div', { class: 'dw-section' }, [
        el('p', { class: 'dw-section-label', text: 'BROWSER WALLETS' }),
        el('div', { class: 'dw-list' }, walletRows),
      ])
    );

    if (extraRows.length > 0) {
      bodyNodes.push(
        el('div', { class: 'dw-section' }, [
          el('p', { class: 'dw-section-label', text: 'OTHER WALLETS IN THIS BROWSER' }),
          el('div', { class: 'dw-list dw-list-extra' }, extraRows),
        ])
      );
    }

    bodyNodes.push(
      el('hr', { class: 'dw-divider' }),
      el('div', { class: 'dw-section' }, [
        el('p', { class: 'dw-section-label', text: 'MOBILE WALLET' }),
        mobileBtn,
      ])
    );

    modalRef = openModal({
      title: 'Connect a wallet',
      content: bodyNodes,
      initialFocus: detectedRows[0] || mobileBtn,
      onClose: () => finish(null),
    });
  });
}

/**
 * Header / inline entry point. Not connected: open the wallet picker.
 * Connected: toggle the wallet menu anchored to the clicked button.
 * Never asks for a signature or a transaction.
 * @param {HTMLElement} [anchorBtn]
 * @returns {Promise<string | null>}
 */
export function openConnectPanel(anchorBtn) {
  if (wallet.address) {
    const anchor = anchorBtn instanceof HTMLElement ? anchorBtn : findAnchorButton();
    if (activeConnectedMenu && activeConnectedMenu.opener === anchor) {
      closeConnectedMenu(true);
    } else {
      openConnectedMenu(anchor);
    }
    return Promise.resolve(wallet.address);
  }
  return showConnectPanel('');
}

/* ============================================================
 * Chain guard (Robinhood Chain 4663 / 0x1237)
 * ============================================================ */

/**
 * Ensure the connected wallet is on Robinhood Chain (4663).
 * Returns false on any other chain or if cancelled.
 * @returns {Promise<boolean>}
 */
export async function requireChain() {
  // Always the provider the person picked (never window.ethereum).
  const provider = getProvider();
  if (!provider) {
    return false;
  }

  try {
    const raw = await provider.request({ method: 'eth_chainId' });
    wallet.chainId = parseChainId(raw);
    notifySubscribers();
  } catch {
    // Keep existing known chainId if read fails.
  }

  if (wallet.chainId === CHAIN_ID) {
    return true;
  }

  return new Promise((resolve) => {
    const errorSlot = el('div');
    let settled = false;
    let modalRef = null;

    function finish(ok) {
      if (settled) return;
      settled = true;
      resolve(ok);
    }

    function setError(message) {
      errorSlot.textContent = '';
      if (message) {
        errorSlot.appendChild(el('p', { class: 'dw-error', role: 'alert', text: message }));
      }
    }

    const cancelBtn = el('button', {
      type: 'button',
      class: 'btn-secondary',
      text: 'Cancel',
      onClick: () => {
        if (modalRef) modalRef.close(true);
        finish(false);
      },
    });

    const switchBtn = el('button', {
      type: 'button',
      class: 'btn-primary',
      text: 'Switch to Robinhood Chain',
      onClick: async () => {
        setError('');
        try {
          await provider.request({
            method: 'wallet_switchEthereumChain',
            params: [{ chainId: CHAIN_ID_HEX }],
          });
        } catch (switchErr) {
          const code =
            switchErr && typeof switchErr === 'object' && 'code' in switchErr
              ? switchErr.code
              : undefined;
          if (code === 4902) {
            try {
              await provider.request({
                method: 'wallet_addEthereumChain',
                params: [
                  {
                    chainId: CHAIN_ID_HEX,
                    chainName: CHAIN_NAME,
                    rpcUrls: [RPC_URL],
                    nativeCurrency: { ...NATIVE_CURRENCY },
                  },
                ],
              });
            } catch (addErr) {
              setError(humanizeError(addErr));
              return;
            }
          } else {
            setError(humanizeError(switchErr));
            return;
          }
        }

        try {
          const nextRaw = await provider.request({ method: 'eth_chainId' });
          wallet.chainId = parseChainId(nextRaw);
          notifySubscribers();
        } catch {
          wallet.chainId = null;
        }

        if (wallet.chainId === CHAIN_ID) {
          if (modalRef) modalRef.close(true);
          finish(true);
        } else {
          setError('Your wallet is still on another network. Please switch to Robinhood Chain (4663).');
        }
      },
    });

    modalRef = openModal({
      title: 'Wrong network',
      initialFocus: cancelBtn,
      content: [
        el('p', {
          class: 'dw-note',
          text: 'Switch to Robinhood Chain to continue.',
        }),
        errorSlot,
        el('div', { class: 'dw-actions' }, [cancelBtn, switchBtn]),
      ],
      onClose: () => finish(false),
    });
  });
}

/* ============================================================
 * Mandatory confirm panel before any eth_sendTransaction
 * ============================================================ */

/**
 * Show the full transaction confirmation panel.
 * Resolves true ONLY when the person presses Confirm on chain 4663.
 * Cancel is focused first.
 * @param {{ to: string, valueWei?: bigint | string | number, data?: string, summary: string }} tx
 * @returns {Promise<boolean>}
 */
export async function confirmSend({ to, valueWei = 0n, data = '0x', summary = '' }) {
  const recipient = typeof to === 'string' ? to.trim() : '';
  const wei = toBigIntAmount(valueWei);

  return new Promise((resolve) => {
    let settled = false;
    let modalRef = null;
    let unsub = null;

    function finish(confirmed) {
      if (settled) return;
      settled = true;
      if (unsub) unsub();
      resolve(confirmed);
    }

    const cancelBtn = el('button', {
      type: 'button',
      class: 'btn-secondary',
      text: 'Cancel',
      onClick: () => {
        if (modalRef) modalRef.close(true);
        finish(false);
      },
    });

    const isValidRecipient = recipient.length > 0;
    const isValidValue = wei !== null;
    const isWrongChain = wallet.chainId !== CHAIN_ID;

    const confirmBtn = /** @type {HTMLButtonElement} */ (
      el('button', {
        type: 'button',
        class: 'btn-primary',
        text: 'Confirm',
        disabled: isWrongChain || !isValidRecipient || !isValidValue,
        onClick: () => {
          if (wallet.chainId !== CHAIN_ID) return;
          if (modalRef) modalRef.close(true);
          finish(true);
        },
      })
    );

    const chainWarning = el('p', {
      class: 'dw-error',
      role: 'alert',
      text: 'Switch to Robinhood Chain (4663) before confirming this transaction.',
    });
    if (!isWrongChain) chainWarning.hidden = true;

    unsub = wallet.subscribe((state) => {
      const wrong = state.chainId !== CHAIN_ID;
      confirmBtn.disabled = wrong || !isValidRecipient || !isValidValue;
      chainWarning.hidden = !wrong;
    });

    const ethDisplay = isValidValue ? `${formatWeiToEth(wei)} ETH` : 'Invalid amount';
    const weiDisplay = isValidValue ? `${wei.toString()} wei` : 'Could not read amount';
    const hasCalldata = typeof data === 'string' && data.trim() !== '' && data.trim() !== '0x';

    const content = [
      el('p', {
        class: 'dw-summary',
        text: summary || 'Review the transaction details below before confirming.',
      }),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Full recipient address' }),
        el('div', { class: 'dw-field-row' }, [
          el('p', { class: 'dw-address', text: isValidRecipient ? recipient : 'Missing recipient' }),
          isValidRecipient ? copyButton(recipient, 'Copy') : null,
        ]),
      ]),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Value' }),
        el('p', { class: 'dw-value-main', text: ethDisplay }),
        el('p', { class: 'dw-value-sub', text: weiDisplay }),
      ]),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Network' }),
        el('p', { class: 'dw-value-sub', text: `${CHAIN_NAME} (${CHAIN_ID})` }),
      ]),
    ];

    if (hasCalldata) {
      content.push(
        el('div', { class: 'dw-field' }, [
          el('span', { class: 'dw-field-label', text: 'Includes contract data' }),
          el('p', {
            class: 'dw-value-sub',
            text: `${Math.max(0, (data.trim().length - 2) / 2)} bytes attached`,
          }),
        ])
      );
    }

    content.push(chainWarning, el('div', { class: 'dw-actions' }, [cancelBtn, confirmBtn]));

    modalRef = openModal({
      title: 'Confirm transaction',
      initialFocus: cancelBtn,
      content,
      onClose: () => finish(false),
    });
  });
}

/* ============================================================
 * Read-only JSON-RPC client (12s timeout, 1 retry after 600ms)
 * ============================================================ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Call Robinhood Chain JSON-RPC for read operations.
 * 12s AbortController timeout, 1 retry after 600ms on network error or HTTP 429/503.
 * Never throws; resolves to { result } or { error, code }.
 * @param {string} method
 * @param {unknown[]} [params=[]]
 * @returns {Promise<{ result?: any, error?: string, code?: number }>}
 */
export async function rpc(method, params = []) {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: String(method || ''),
    params: Array.isArray(params) ? params : [],
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);

    try {
      const response = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if ((response.status === 429 || response.status === 503) && attempt === 0) {
        await sleep(RPC_RETRY_DELAY_MS);
        continue;
      }

      if (!response.ok) {
        return {
          error: humanizeError({ code: response.status }),
          code: response.status,
        };
      }

      let json;
      try {
        json = await response.json();
      } catch {
        return { error: 'The network returned an unreadable response.' };
      }

      if (json && json.error) {
        const rpcCode = typeof json.error.code === 'number' ? json.error.code : -32603;
        return {
          error: humanizeError({ code: rpcCode }),
          code: rpcCode,
        };
      }

      return { result: json ? json.result : null };
    } catch (err) {
      clearTimeout(timer);
      if (attempt === 0) {
        await sleep(RPC_RETRY_DELAY_MS);
        continue;
      }
      return {
        error: humanizeError(err),
      };
    }
  }

  return { error: 'The network request could not be completed. Please try again.' };
}

/* ============================================================
 * Signing helpers
 * ============================================================ */

function utf8ToHex(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let hex = '0x';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Ask the connected wallet to sign a plain-text message via personal_sign.
 * Never throws raw RPC errors.
 * @param {string} message
 * @returns {Promise<{ result?: string, error?: string }>}
 */
export async function personalSign(message) {
  const provider = getProvider();
  if (!provider || !wallet.address) {
    return { error: 'Connect a wallet first before signing a message.' };
  }

  try {
    const signature = await provider.request({
      method: 'personal_sign',
      params: [utf8ToHex(message), wallet.address],
    });
    return { result: String(signature) };
  } catch (err) {
    return { error: humanizeError(err) };
  }
}

/**
 * Show a plain-language preview of typed data (who can spend, how much at most,
 * and until when) before asking the connected wallet to sign it.
 * @param {Record<string, unknown> | string} typedData
 * @returns {Promise<{ result?: string, error?: string }>}
 */
export async function signTypedData(typedData) {
  const provider = getProvider();
  if (!provider || !wallet.address) {
    return { error: 'Connect a wallet first before signing typed data.' };
  }

  const decoded = decodeTypedDataForReview(typedData);
  if (!decoded.parsed) {
    return { error: 'This signature request could not be read as valid typed data.' };
  }

  const approved = await new Promise((resolve) => {
    let settled = false;
    let modalRef = null;

    function finish(ok) {
      if (settled) return;
      settled = true;
      resolve(ok);
    }

    const cancelBtn = el('button', {
      type: 'button',
      class: 'btn-secondary',
      text: 'Cancel',
      onClick: () => {
        if (modalRef) modalRef.close(true);
        finish(false);
      },
    });

    const continueBtn = el('button', {
      type: 'button',
      class: 'btn-primary',
      text: 'Continue to wallet',
      onClick: () => {
        if (modalRef) modalRef.close(true);
        finish(true);
      },
    });

    const chainText = decoded.domainChainId
      ? `${decoded.domainName} (chain ${decoded.domainChainId})`
      : decoded.domainName;

    const nodes = [
      el('p', {
        class: 'dw-note',
        text: 'Review what this signature would allow before your wallet asks you to sign.',
      }),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Who can spend' }),
        el('div', { class: 'dw-field-row' }, [
          el('p', { class: 'dw-address', text: decoded.spender }),
          /^0x[0-9a-fA-F]{40}$/.test(decoded.spender) ? copyButton(decoded.spender, 'Copy') : null,
        ]),
      ]),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'How much at most' }),
        el('p', { class: 'dw-value-main', text: decoded.amount }),
      ]),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Until when' }),
        el('p', { class: 'dw-value-sub', text: decoded.until }),
      ]),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Contract' }),
        el('p', { class: 'dw-value-sub', text: `${decoded.primaryType} · ${chainText}` }),
        decoded.verifyingContract
          ? el('p', { class: 'dw-address', text: decoded.verifyingContract })
          : null,
      ]),
      el('div', { class: 'dw-actions' }, [cancelBtn, continueBtn]),
    ];

    modalRef = openModal({
      title: 'Review signature request',
      initialFocus: cancelBtn,
      content: nodes,
      onClose: () => finish(false),
    });
  });

  if (!approved) {
    return { error: 'You cancelled the signature request.' };
  }

  try {
    const signature = await provider.request({
      method: 'eth_signTypedData_v4',
      params: [wallet.address, JSON.stringify(decoded.parsed)],
    });
    return { result: String(signature) };
  } catch (err) {
    return { error: humanizeError(err) };
  }
}
