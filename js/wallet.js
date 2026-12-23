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
 */

import { el, copyButton } from './ui.js';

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
const DISCONNECT_NOTICE =
  'Draut has forgotten your wallet. To remove this site from the wallet itself, use its connected sites list.';
const PENDING_REQUEST_ERROR =
  'A request is already open in your wallet. Open your wallet window to finish it.';

const WALLET_CATALOGUE = Object.freeze([
  Object.freeze({
    id: 'metamask',
    name: 'MetaMask',
    url: 'https://metamask.io',
    rdns: ['io.metamask', 'io.metamask.flask', 'io.metamask.mmi'],
    aliases: ['metamask'],
  }),
  Object.freeze({
    id: 'rabby',
    name: 'Rabby',
    url: 'https://rabby.io',
    rdns: ['io.rabby'],
    aliases: ['rabby'],
  }),
  Object.freeze({
    id: 'coinbase',
    name: 'Coinbase Wallet',
    url: 'https://www.coinbase.com/wallet',
    rdns: ['com.coinbase.wallet'],
    aliases: ['coinbase'],
  }),
  Object.freeze({
    id: 'phantom',
    name: 'Phantom',
    url: 'https://phantom.app',
    rdns: ['app.phantom'],
    aliases: ['phantom'],
  }),
  Object.freeze({
    id: 'okx',
    name: 'OKX Wallet',
    url: 'https://www.okx.com/web3',
    rdns: ['com.okex.wallet'],
    aliases: ['okx', 'okex'],
  }),
  Object.freeze({
    id: 'trust',
    name: 'Trust Wallet',
    url: 'https://trustwallet.com',
    rdns: ['com.trustwallet.app'],
    aliases: ['trust wallet', 'trust'],
  }),
  Object.freeze({
    id: 'brave',
    name: 'Brave Wallet',
    url: 'https://brave.com/wallet',
    rdns: ['com.brave.wallet'],
    aliases: ['brave'],
  }),
]);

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
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function forgetWallet() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(WALLET_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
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
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(syncHeaderWalletButtons);
  } else {
    syncHeaderWalletButtons();
  }
}

function handleAccountsChanged(accounts) {
  const next = Array.isArray(accounts) && accounts.length > 0 ? String(accounts[0]) : null;
  wallet.address = next;
  if (!next) {
    detachProviderListeners();
    forgetWallet();
    wallet.provider = null;
    wallet.chainId = null;
    wallet.name = null;
    wallet.icon = '';
  }
  notifySubscribers();
}

function handleChainChanged(chainIdHex) {
  wallet.chainId = parseChainId(chainIdHex);
  notifySubscribers();
}

function handleDisconnect() {
  detachProviderListeners();
  forgetWallet();
  wallet.provider = null;
  wallet.address = null;
  wallet.chainId = null;
  wallet.name = null;
  wallet.icon = '';
  notifySubscribers();
}

function detachProviderListeners() {
  if (!attachedProvider) return;
  if (typeof attachedProvider.removeListener === 'function') {
    attachedProvider.removeListener('accountsChanged', handleAccountsChanged);
    attachedProvider.removeListener('chainChanged', handleChainChanged);
    attachedProvider.removeListener('disconnect', handleDisconnect);
  }
  attachedProvider = null;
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
 * Forget the wallet in Draut and attempt wallet_revokePermissions when supported.
 * Never claims the wallet itself was disconnected if revoking fails or is unsupported.
 * @returns {Promise<void>}
 */
export async function disconnect() {
  const prevProvider = wallet.provider;

  detachProviderListeners();
  forgetWallet();

  wallet.provider = null;
  wallet.address = null;
  wallet.chainId = null;
  wallet.name = null;
  wallet.icon = '';
  notifySubscribers();

  if (prevProvider && typeof prevProvider.request === 'function') {
    try {
      await prevProvider.request({
        method: 'wallet_revokePermissions',
        params: [{ eth_accounts: {} }],
      });
    } catch {
      // Wallet may not support wallet_revokePermissions.
    }
  }
}

/* ============================================================
 * EIP-6963 provider discovery (window.ethereum fallback only)
 * ============================================================ */

const announcedProviders = new Map();
let discoveryListenerBound = false;

function ensureDiscoveryListener() {
  if (discoveryListenerBound || typeof window === 'undefined') return;
  discoveryListenerBound = true;

  window.addEventListener('eip6963:announceProvider', (event) => {
    const detail = event && 'detail' in event ? event.detail : null;
    if (!detail || !detail.provider || !detail.info) return;
    const key = String(detail.info.uuid || detail.info.rdns || detail.info.name || announcedProviders.size);
    announcedProviders.set(key, {
      id: key,
      name: String(detail.info.name || 'Browser wallet'),
      icon: typeof detail.info.icon === 'string' ? detail.info.icon : '',
      rdns: typeof detail.info.rdns === 'string' ? detail.info.rdns : '',
      provider: detail.provider,
    });
  });
}

function discoverProviders() {
  if (typeof window === 'undefined') return [];
  ensureDiscoveryListener();
  try {
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  } catch {
    // Ignore environments without Event constructor support.
  }

  if (announcedProviders.size > 0) {
    return Array.from(announcedProviders.values());
  }

  if (window.ethereum && typeof window.ethereum.request === 'function') {
    const eth = window.ethereum;
    const isPhantom = Boolean(eth.isPhantom);
    const isRabby = Boolean(eth.isRabby);
    const isCoinbase = Boolean(eth.isCoinbaseWallet);
    const isOkx = Boolean(eth.isOkxWallet || eth.isOKExWallet);
    const isTrust = Boolean(eth.isTrust || eth.isTrustWallet);
    const isBrave = Boolean(eth.isBraveWallet);
    const isMetaMask = Boolean(eth.isMetaMask && !isRabby && !isBrave && !isPhantom);

    const name = isRabby
      ? 'Rabby'
      : isCoinbase
        ? 'Coinbase Wallet'
        : isPhantom
          ? 'Phantom'
          : isOkx
            ? 'OKX Wallet'
            : isTrust
              ? 'Trust Wallet'
              : isBrave
                ? 'Brave Wallet'
                : isMetaMask
                  ? 'MetaMask'
                  : 'Browser wallet';
    const rdns = isRabby
      ? 'io.rabby'
      : isCoinbase
        ? 'com.coinbase.wallet'
        : isPhantom
          ? 'app.phantom'
          : isOkx
            ? 'com.okex.wallet'
            : isTrust
              ? 'com.trustwallet.app'
              : isBrave
                ? 'com.brave.wallet'
                : isMetaMask
                  ? 'io.metamask'
                  : '';

    return [
      {
        id: 'window-ethereum',
        name,
        icon: '',
        rdns,
        provider: eth,
      },
    ];
  }

  return [];
}

function matchesCatalogueEntry(providerEntry, catEntry) {
  const pRdns = String(providerEntry.rdns || '').toLowerCase();
  const pName = String(providerEntry.name || '').toLowerCase();
  if (pRdns && catEntry.rdns.some((r) => pRdns === r || pRdns.startsWith(`${r}.`))) {
    return true;
  }
  if (pName && catEntry.aliases.some((alias) => pName.includes(alias))) {
    return true;
  }
  return false;
}

function buildWalletList(providers) {
  const used = new Set();
  const detected = [];
  const install = [];

  for (const cat of WALLET_CATALOGUE) {
    const match = providers.find((p) => !used.has(p.id) && matchesCatalogueEntry(p, cat));
    if (match) {
      used.add(match.id);
      detected.push({
        id: match.id,
        name: match.name || cat.name,
        icon: match.icon || '',
        rdns: match.rdns || cat.rdns[0] || '',
        provider: match.provider,
        detected: true,
        url: cat.url,
      });
    } else {
      install.push({
        id: cat.id,
        name: cat.name,
        icon: '',
        rdns: cat.rdns[0] || '',
        provider: null,
        detected: false,
        url: cat.url,
      });
    }
  }

  for (const extra of providers) {
    if (!used.has(extra.id)) {
      detected.push({
        id: extra.id,
        name: extra.name,
        icon: extra.icon || '',
        rdns: extra.rdns || '',
        provider: extra.provider,
        detected: true,
        url: '',
      });
    }
  }

  return { detected, install };
}

async function silentReconnect() {
  const remembered = readRememberedWallet();
  if (!remembered || wallet.address) return;

  const providers = discoverProviders();
  if (providers.length === 0) return;

  const rRdns = String(remembered.rdns || '').toLowerCase();
  const rName = String(remembered.name || '').toLowerCase();
  const rId = String(remembered.id || '');

  const match =
    providers.find((p) => rRdns && String(p.rdns || '').toLowerCase() === rRdns) ||
    providers.find((p) => rId && p.id === rId) ||
    providers.find((p) => rName && String(p.name || '').toLowerCase() === rName);

  if (!match || !match.provider || typeof match.provider.request !== 'function') return;

  try {
    const accounts = await match.provider.request({ method: 'eth_accounts' });
    const address = Array.isArray(accounts) && accounts.length > 0 ? String(accounts[0]) : null;
    if (!address || wallet.address) return;

    let chainId = null;
    try {
      const rawChain = await match.provider.request({ method: 'eth_chainId' });
      chainId = parseChainId(rawChain);
    } catch {
      chainId = null;
    }

    attachProviderListeners(match.provider);
    wallet.provider = match.provider;
    wallet.address = address;
    wallet.chainId = chainId;
    wallet.name = match.name;
    wallet.icon = match.icon || '';
    notifySubscribers();
  } catch {
    // Silent failure only: never prompt or throw on page load.
  }
}

if (typeof window !== 'undefined') {
  ensureDiscoveryListener();
  try {
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  } catch {
    // Ignore non-browser environments.
  }
  setTimeout(silentReconnect, 120);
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
    }
    .dw-panel {
      width: 100%;
      max-width: 480px;
      max-height: calc(100vh - 40px);
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 18px;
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
      gap: 8px;
    }
    .dw-wallet-btn {
      width: 100%;
      justify-content: flex-start;
      gap: 12px;
      padding: 0 14px;
      min-height: 56px;
      height: 56px;
      text-align: left;
    }
    .dw-wallet-row-label {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 500;
      color: var(--ink);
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
    .dw-chip-install {
      border: 1px solid var(--line);
      background-color: transparent;
      color: var(--ink-dim);
    }
    .dw-install-row {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 12px;
      width: 100%;
      min-height: 56px;
      height: 56px;
      padding: 0 14px;
      border: 1px dashed var(--line);
      border-radius: 10px;
      background-color: var(--paper);
      color: var(--ink-dim);
      opacity: 0.68;
      text-decoration: none;
      transition: opacity 160ms ease;
    }
    .dw-install-row:hover {
      opacity: 0.92;
    }
    .dw-install-row .dw-wallet-row-label {
      color: var(--ink-dim);
    }
    .dw-wallet-icon {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      object-fit: contain;
      flex-shrink: 0;
      border: 1px solid var(--line);
      background-color: var(--paper);
    }
    .dw-wallet-fallback {
      width: 24px;
      height: 24px;
      border-radius: 6px;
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
    .dw-pill-icon {
      width: 18px;
      height: 18px;
      border-radius: 4px;
      object-fit: contain;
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
      justify-content: center;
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
    @media (max-width: 440px) {
      .dw-panel {
        padding: 20px;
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

    attachProviderListeners(provider);
    wallet.provider = provider;
    wallet.address = address;
    wallet.chainId = chainId;
    wallet.name = 'Phone wallet';
    wallet.icon = '';
    forgetWallet();
    notifySubscribers();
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

function makePillIcon() {
  if (wallet.icon) {
    const img = el('img', {
      class: 'dw-pill-icon',
      src: wallet.icon,
      alt: '',
      width: '18',
      height: '18',
    });
    img.addEventListener('error', () => {
      img.replaceWith(
        el('span', {
          class: 'dw-pill-fallback',
          'aria-hidden': 'true',
          text: (wallet.name || 'W').slice(0, 1).toUpperCase(),
        })
      );
    });
    return img;
  }
  return el('span', {
    class: 'dw-pill-fallback',
    'aria-hidden': 'true',
    text: (wallet.name || 'W').slice(0, 1).toUpperCase(),
  });
}

function syncHeaderWalletButtons() {
  if (typeof document === 'undefined') return;
  const buttons = document.querySelectorAll('[data-connect-wallet]');
  for (const node of buttons) {
    if (!(node instanceof HTMLElement)) continue;
    if (wallet.address) {
      node.classList.add('dw-header-pill');
      node.setAttribute('aria-haspopup', 'menu');
      node.setAttribute('aria-expanded', activeConnectedMenu ? 'true' : 'false');
      node.setAttribute('title', wallet.address);
      node.setAttribute('aria-label', `Connected wallet ${shortAddress(wallet.address)}`);
      node.replaceChildren(
        makePillIcon(),
        el('span', { text: shortAddress(wallet.address) })
      );
    } else {
      node.classList.remove('dw-header-pill');
      node.removeAttribute('aria-haspopup');
      node.removeAttribute('aria-expanded');
      node.removeAttribute('title');
      node.removeAttribute('aria-label');
      node.textContent = 'Connect wallet';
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

function openConnectedMenu(anchorBtn) {
  ensureWalletStyles();
  closeConnectedMenu(false);

  if (!wallet.address) return null;

  const opener = anchorBtn instanceof HTMLElement ? anchorBtn : findAnchorButton();
  const address = wallet.address;
  const explorerHref = `${EXPLORER_ADDRESS_BASE}${encodeURIComponent(address)}`;

  const disconnectBtn = el('button', {
    type: 'button',
    class: 'btn-secondary dw-menu-disconnect',
    role: 'menuitem',
    text: 'Disconnect',
    onClick: async () => {
      close(false);
      await disconnect();
      showConnectPanel(DISCONNECT_NOTICE);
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

  const menu = el(
    'div',
    {
      class: 'dw-menu-panel',
      role: 'menu',
      'aria-label': 'Connected wallet menu',
      tabindex: '-1',
    },
    [
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Connected address' }),
        el('div', { class: 'dw-field-row' }, [
          el('p', { class: 'dw-address', text: address }),
          copyButton(address, 'Copy'),
        ]),
      ]),
      el('div', { class: 'dw-field' }, [
        el('span', { class: 'dw-field-label', text: 'Network' }),
        el('p', { class: 'dw-value-sub', text: networkLabel(wallet.chainId) }),
      ]),
      explorerLink,
      disconnectBtn,
    ]
  );

  const backdrop = el('div', { class: 'dw-menu-backdrop' });
  let closed = false;

  function positionMenu() {
    if (!opener) {
      menu.style.top = '72px';
      menu.style.right = '16px';
      return;
    }
    const rect = opener.getBoundingClientRect();
    const width = Math.min(320, window.innerWidth - 24);
    let left = rect.right - width;
    if (left < 12) left = 12;
    if (left + width > window.innerWidth - 12) left = window.innerWidth - width - 12;
    const top = Math.min(rect.bottom + 8, window.innerHeight - 260);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.max(12, Math.round(top))}px`;
  }

  function handleKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    }
  }

  function close(restoreFocus = false) {
    if (closed) return;
    closed = true;
    activeConnectedMenu = null;
    document.removeEventListener('keydown', handleKeydown);
    window.removeEventListener('resize', positionMenu);
    backdrop.remove();
    menu.remove();
    syncHeaderWalletButtons();
    if (restoreFocus && opener && opener.isConnected && typeof opener.focus === 'function') {
      opener.focus();
    }
  }

  backdrop.addEventListener('mousedown', () => close(true));
  document.addEventListener('keydown', handleKeydown);
  window.addEventListener('resize', positionMenu);

  document.body.appendChild(backdrop);
  document.body.appendChild(menu);
  positionMenu();
  activeConnectedMenu = { close };
  syncHeaderWalletButtons();

  requestAnimationFrame(() => {
    if (!closed) {
      explorerLink.focus();
    }
  });

  return close;
}

/* ============================================================
 * Connect panel
 * ============================================================ */

function createRowIcon(entry) {
  if (entry.icon) {
    const img = el('img', {
      class: 'dw-wallet-icon',
      src: entry.icon,
      alt: '',
      width: '24',
      height: '24',
    });
    img.addEventListener('error', () => {
      img.replaceWith(
        el('span', {
          class: 'dw-wallet-fallback',
          'aria-hidden': 'true',
          text: entry.name.slice(0, 1).toUpperCase(),
        })
      );
    });
    return img;
  }
  return el('span', {
    class: 'dw-wallet-fallback',
    'aria-hidden': 'true',
    text: entry.name.slice(0, 1).toUpperCase(),
  });
}

function showConnectPanel(initialNotice = '') {
  return new Promise((resolve) => {
    const providers = discoverProviders();
    const { detected, install } = buildWalletList(providers);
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

    const detectedRows = [];
    for (const entry of detected) {
      const btn = /** @type {HTMLButtonElement} */ (
        el(
          'button',
          {
            type: 'button',
            class: 'btn-secondary dw-wallet-btn',
            onClick: async () => {
              if (btn.disabled) return;
              setError('');
              btn.disabled = true;
              try {
                const accounts = await entry.provider.request({ method: 'eth_requestAccounts' });
                const address =
                  Array.isArray(accounts) && accounts.length > 0 ? String(accounts[0]) : null;
                if (!address) {
                  setError('Your wallet did not return an account.');
                  return;
                }
                let chainId = null;
                try {
                  const rawChain = await entry.provider.request({ method: 'eth_chainId' });
                  chainId = parseChainId(rawChain);
                } catch {
                  chainId = null;
                }
                attachProviderListeners(entry.provider);
                wallet.provider = entry.provider;
                wallet.address = address;
                wallet.chainId = chainId;
                wallet.name = entry.name;
                wallet.icon = entry.icon || '';
                rememberWallet(entry);
                notifySubscribers();
                if (modalRef) modalRef.close(true);
                finish(address);
              } catch (err) {
                if (isUserRejection(err)) {
                  if (modalRef) modalRef.close(true);
                  finish(null);
                  return;
                }
                if (isPendingRequestError(err)) {
                  setError(PENDING_REQUEST_ERROR);
                  return;
                }
                setError(humanizeError(err));
              } finally {
                btn.disabled = false;
              }
            },
          },
          [
            createRowIcon(entry),
            el('span', { class: 'dw-wallet-row-label', text: entry.name }),
            el('span', { class: 'dw-chip dw-chip-detected', text: 'DETECTED' }),
          ]
        )
      );
      detectedRows.push(btn);
    }

    const installRows = [];
    for (const entry of install) {
      installRows.push(
        el(
          'a',
          {
            class: 'dw-install-row',
            href: entry.url,
            target: '_blank',
            rel: 'noopener noreferrer',
          },
          [
            createRowIcon(entry),
            el('span', { class: 'dw-wallet-row-label', text: entry.name }),
            el('span', { class: 'dw-chip dw-chip-install', text: 'INSTALL' }),
          ]
        )
      );
    }

    const mobileLabel = el('span', { class: 'dw-wallet-row-label', text: 'Scan with a phone' });
    const mobileBtn = /** @type {HTMLButtonElement} */ (
      el(
        'button',
        {
          type: 'button',
          class: 'btn-secondary dw-wallet-btn',
          onClick: async () => {
            if (mobileBtn.disabled) return;
            setError('');
            mobileBtn.disabled = true;
            mobileLabel.textContent = 'Opening…';
            try {
              const address = await connectViaQr(setError);
              if (address) {
                if (modalRef) modalRef.close(true);
                finish(address);
              }
            } finally {
              mobileBtn.disabled = false;
              mobileLabel.textContent = 'Scan with a phone';
            }
          },
        },
        [
          el('span', { class: 'dw-wallet-fallback', 'aria-hidden': 'true', text: 'QR' }),
          mobileLabel,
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
          text: 'Connecting shows us your public address. Nothing more.',
        })
      );
    }

    bodyNodes.push(errorSlot);

    if (detectedRows.length > 0) {
      bodyNodes.push(
        el('div', { class: 'dw-section' }, [
          el('p', { class: 'dw-section-label', text: 'INSTALLED' }),
          el('div', { class: 'dw-list' }, detectedRows),
        ])
      );
    }

    bodyNodes.push(
      el('div', { class: 'dw-section' }, [
        el('p', { class: 'dw-section-label', text: 'MOBILE WALLET' }),
        mobileBtn,
      ])
    );

    if (installRows.length > 0) {
      bodyNodes.push(
        el('hr', { class: 'dw-divider' }),
        el('div', { class: 'dw-section' }, [
          el('p', { class: 'dw-section-label', text: 'NO WALLET YET' }),
          el('div', { class: 'dw-list' }, installRows),
        ])
      );
    }

    modalRef = openModal({
      title: 'Connect wallet',
      content: bodyNodes,
      onClose: () => finish(null),
    });
  });
}

/**
 * Open the wallet connection panel, or the connected header menu if already connected.
 * @returns {Promise<string | null>}
 */
export function openConnectPanel() {
  if (wallet.address) {
    if (activeConnectedMenu) {
      closeConnectedMenu(true);
    } else {
      openConnectedMenu(findAnchorButton());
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
  if (!wallet.provider || typeof wallet.provider.request !== 'function') {
    return false;
  }

  try {
    const raw = await wallet.provider.request({ method: 'eth_chainId' });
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
          await wallet.provider.request({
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
              await wallet.provider.request({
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
          const nextRaw = await wallet.provider.request({ method: 'eth_chainId' });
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
  if (!wallet.provider || !wallet.address) {
    return { error: 'Connect a wallet first before signing a message.' };
  }

  try {
    const signature = await wallet.provider.request({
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
  if (!wallet.provider || !wallet.address) {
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
    const signature = await wallet.provider.request({
      method: 'eth_signTypedData_v4',
      params: [wallet.address, JSON.stringify(decoded.parsed)],
    });
    return { result: String(signature) };
  } catch (err) {
    return { error: humanizeError(err) };
  }
}
