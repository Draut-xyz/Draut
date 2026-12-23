/**
 * Draut chain read & simulation layer for Robinhood Chain (4663).
 * Uses rpc() from js/wallet.js (12s AbortController timeout + 1 retry after 600ms
 * on network error or HTTP 429/503 only, never on other 4xx).
 *
 * Pure chain module:
 * - Never touches the DOM.
 * - Never throws or leaves unhandled rejections.
 * - BigInt only for amounts, allowances, and block numbers.
 * - CHECK_UNAVAILABLE is always a BLOCK finding, never ALLOW.
 */

import { rpc, toBigIntAmount } from './wallet.js';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

// ERC-20 & ERC-721 selectors and event topics
const SEL_NAME = '0x06fdde03';
const SEL_SYMBOL = '0x95d89b41';
const SEL_DECIMALS = '0x313ce567';
const SEL_ALLOWANCE = '0xdd62ed3e';
const SEL_ERROR_STRING = '0x08c379a0';
const SEL_PANIC_UINT = '0x4e487b71';

const TOPIC_TRANSFER =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// 1,000 ETH state override so gas balance never causes eth_simulateV1 to fail
const SIM_BALANCE_OVERRIDE_HEX = '0x3635c9adc5dea00000';

// Lifetime cache for addressKind() results (successful lookups only)
const addressKindCache = new Map();

/* ============================================================
 * Pure decoding helpers
 * ============================================================ */

function padAddressWord(address) {
  return address.slice(2).toLowerCase().padStart(64, '0');
}

function topicToAddress(topic) {
  if (typeof topic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return '';
  return `0x${topic.slice(26, 66).toLowerCase()}`;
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

/**
 * Classify bytecode from eth_getCode, including EIP-7702 delegation indicators (ef0100...).
 * @param {unknown} rawCode
 * @returns {{ type: 'contract' | 'eoa' | 'unknown', delegated: boolean, delegateTo: string | null }}
 */
export function parseAddressKindCode(rawCode) {
  if (typeof rawCode !== 'string') {
    return { type: 'unknown', delegated: false, delegateTo: null };
  }
  const code = rawCode.trim().toLowerCase();
  if (!code || code === '0x' || code === '0x0') {
    return { type: 'eoa', delegated: false, delegateTo: null };
  }
  // EIP-7702 delegation designator: 0xef0100 + 20-byte implementation address
  if (code.startsWith('0xef0100') && code.length >= 48) {
    const delegateTo = `0x${code.slice(8, 48)}`;
    return { type: 'eoa', delegated: true, delegateTo };
  }
  if (/^0x[0-9a-f]+$/.test(code)) {
    return { type: 'contract', delegated: false, delegateTo: null };
  }
  return { type: 'unknown', delegated: false, delegateTo: null };
}

/**
 * Decode an ABI-encoded dynamic string OR legacy bytes32 value as UTF-8, trimming nulls.
 * Returns null if unreadable. Never guesses.
 * @param {unknown} rawHex
 * @returns {string | null}
 */
export function decodeAbiStringOrBytes32(rawHex) {
  if (typeof rawHex !== 'string') return null;
  const hex = rawHex.trim();
  if (!/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  const body = hex.slice(2);
  if (body.length === 0) return null;

  const decoder = new TextDecoder('utf-8', { fatal: false });

  try {
    // Dynamic ABI string: 32-byte offset (0x20) + 32-byte byte length + UTF-8 bytes
    if (body.length >= 128) {
      const offset = parseHexBigInt(`0x${body.slice(0, 64)}`);
      if (offset === 32n) {
        const lenBig = parseHexBigInt(`0x${body.slice(64, 128)}`);
        if (lenBig !== null && lenBig >= 0n && lenBig <= 1024n) {
          const byteLen = Number(lenBig);
          if (body.length >= 128 + byteLen * 2) {
            const bytes = new Uint8Array(byteLen);
            for (let i = 0; i < byteLen; i += 1) {
              bytes[i] = parseInt(body.slice(128 + i * 2, 130 + i * 2), 16);
            }
            const text = decoder.decode(bytes).replace(/\0+$/g, '').trim();
            return text || null;
          }
        }
      }
    }

    // Legacy fixed bytes32 (32 bytes = 64 hex chars)
    if (body.length === 64) {
      const bytes = [];
      for (let i = 0; i < 64; i += 2) {
        const byte = parseInt(body.slice(i, i + 2), 16);
        if (byte === 0) break;
        bytes.push(byte);
      }
      if (bytes.length === 0) return null;
      const text = decoder.decode(new Uint8Array(bytes)).replace(/\0+$/g, '').trim();
      return text || null;
    }
  } catch {
    return null;
  }

  return null;
}

const PANIC_REASONS = {
  0x00n: 'Generic compiler panic',
  0x01n: 'Assertion failed',
  0x11n: 'Arithmetic overflow or underflow',
  0x12n: 'Division or modulo by zero',
  0x21n: 'Invalid enum value',
  0x22n: 'Corrupted storage byte array',
  0x31n: 'Pop on empty array',
  0x32n: 'Array index out of bounds',
  0x41n: 'Too much memory allocated',
  0x51n: 'Called zero-initialized internal function',
};

/**
 * Decode an Error(string) or Panic(uint256) revert payload from hex data.
 * Returns null if no recognizable revert reason is present.
 * @param {unknown} rawHex
 * @returns {string | null}
 */
export function decodeRevertReason(rawHex) {
  if (typeof rawHex !== 'string') return null;
  const hex = rawHex.trim();
  if (!/^0x[0-9a-fA-F]{10,}$/.test(hex)) return null;

  const selector = hex.slice(0, 10).toLowerCase();
  const body = `0x${hex.slice(10)}`;

  if (selector === SEL_ERROR_STRING) {
    const msg = decodeAbiStringOrBytes32(body);
    return msg ? `Transaction reverted: ${msg}` : 'Transaction reverted.';
  }

  if (selector === SEL_PANIC_UINT && hex.length >= 74) {
    const code = parseHexBigInt(`0x${hex.slice(10, 74)}`);
    if (code !== null && code in PANIC_REASONS) {
      return `Transaction panicked: ${PANIC_REASONS[code]}.`;
    }
    return 'Transaction panicked during execution.';
  }

  return null;
}

/**
 * Decode ERC-20 and ERC-721 Transfer logs from a transaction receipt or simulation call.
 * Uses BigInt for all amounts and token IDs. Never throws.
 * @param {{ logs?: Array<any> } | Array<any> | null | undefined} receipt
 * @returns {Array<{
 *   token: string,
 *   from: string,
 *   to: string,
 *   amount: bigint | null,
 *   tokenId: bigint | null,
 *   kind: 'erc20' | 'erc721',
 *   logIndex: string | null
 * }>}
 */
export function decodeTransferLogs(receipt) {
  try {
    const logs = Array.isArray(receipt)
      ? receipt
      : receipt && typeof receipt === 'object' && Array.isArray(receipt.logs)
        ? receipt.logs
        : [];

    const out = [];
    for (const log of logs) {
      if (!log || typeof log !== 'object') continue;
      const topics = Array.isArray(log.topics) ? log.topics : [];
      if (topics.length < 3) continue;
      if (String(topics[0] || '').toLowerCase() !== TOPIC_TRANSFER) continue;

      const token = typeof log.address === 'string' ? log.address.toLowerCase() : '';
      const from = topicToAddress(topics[1]);
      const to = topicToAddress(topics[2]);
      if (!from || !to) continue;

      const logIndex =
        typeof log.logIndex === 'string' || typeof log.logIndex === 'number'
          ? String(log.logIndex)
          : null;

      if (topics.length >= 4) {
        const tokenId = parseHexBigInt(topics[3]);
        out.push({
          token,
          from,
          to,
          amount: 1n,
          tokenId,
          kind: 'erc721',
          logIndex,
        });
      } else {
        const amount = parseHexBigInt(typeof log.data === 'string' ? log.data : '');
        out.push({
          token,
          from,
          to,
          amount,
          tokenId: null,
          kind: 'erc20',
          logIndex,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/* ============================================================
 * RPC read functions
 * ============================================================ */

/**
 * Return the current Robinhood Chain block number as BigInt, or null on failure.
 * @returns {Promise<bigint | null>}
 */
export async function blockNumber() {
  try {
    const res = await rpc('eth_blockNumber', []);
    if (res.error) return null;
    return parseHexBigInt(res.result);
  } catch {
    return null;
  }
}

/**
 * Read eth_getCode for an address and classify it as "contract", "eoa", or "unknown".
 * Detects EIP-7702 delegation indicators (ef0100...).
 * Caches successful results in memory for the lifetime of the page.
 * @param {string} address
 * @returns {Promise<{ type: 'contract' | 'eoa' | 'unknown', delegated: boolean, delegateTo: string | null }>}
 */
export async function addressKind(address) {
  try {
    const addr = typeof address === 'string' ? address.trim().toLowerCase() : '';
    if (!ADDRESS_RE.test(addr)) {
      return { type: 'unknown', delegated: false, delegateTo: null };
    }

    if (addressKindCache.has(addr)) {
      return addressKindCache.get(addr);
    }

    const res = await rpc('eth_getCode', [addr, 'latest']);
    if (res.error) {
      return { type: 'unknown', delegated: false, delegateTo: null };
    }

    const result = parseAddressKindCode(res.result);
    if (result.type !== 'unknown') {
      addressKindCache.set(addr, result);
    }
    return result;
  } catch {
    return { type: 'unknown', delegated: false, delegateTo: null };
  }
}

/**
 * Perform a read-only eth_call against the latest block.
 * Never throws; returns { result } or { error, code }.
 * @param {string} to
 * @param {string} data
 * @returns {Promise<{ result?: any, error?: string, code?: number }>}
 */
export async function ethCall(to, data) {
  try {
    const target = typeof to === 'string' ? to.trim() : '';
    if (!ADDRESS_RE.test(target)) {
      return { error: 'Invalid target address.' };
    }
    const callData = typeof data === 'string' && data.trim() ? data.trim() : '0x';
    return await rpc('eth_call', [{ to: target, data: callData }, 'latest']);
  } catch {
    return { error: 'Could not read contract data right now.' };
  }
}

/**
 * Read ERC-20 name(), symbol(), and decimals() via eth_call.
 * Handles both dynamic ABI strings and legacy bytes32 UTF-8 values.
 * Returns nulls — never guesses — when any call fails.
 * @param {string} address
 * @returns {Promise<{ name: string | null, symbol: string | null, decimals: number | null }>}
 */
export async function tokenInfo(address) {
  const empty = { name: null, symbol: null, decimals: null };
  try {
    const addr = typeof address === 'string' ? address.trim() : '';
    if (!ADDRESS_RE.test(addr)) return empty;

    const [nameRes, symbolRes, decimalsRes] = await Promise.all([
      ethCall(addr, SEL_NAME),
      ethCall(addr, SEL_SYMBOL),
      ethCall(addr, SEL_DECIMALS),
    ]);

    const name = nameRes.error ? null : decodeAbiStringOrBytes32(nameRes.result);
    const symbol = symbolRes.error ? null : decodeAbiStringOrBytes32(symbolRes.result);

    let decimals = null;
    if (!decimalsRes.error && typeof decimalsRes.result === 'string') {
      const decBig = parseHexBigInt(decimalsRes.result);
      if (decBig !== null && decBig >= 0n && decBig <= 255n) {
        decimals = Number(decBig);
      }
    }

    return { name, symbol, decimals };
  } catch {
    return empty;
  }
}

/**
 * Read ERC-20 allowance(owner, spender) as BigInt, or null if unavailable.
 * @param {string} token
 * @param {string} owner
 * @param {string} spender
 * @returns {Promise<bigint | null>}
 */
export async function allowance(token, owner, spender) {
  try {
    const t = typeof token === 'string' ? token.trim() : '';
    const o = typeof owner === 'string' ? owner.trim() : '';
    const s = typeof spender === 'string' ? spender.trim() : '';
    if (!ADDRESS_RE.test(t) || !ADDRESS_RE.test(o) || !ADDRESS_RE.test(s)) return null;

    const data = `${SEL_ALLOWANCE}${padAddressWord(o)}${padAddressWord(s)}`;
    const res = await ethCall(t, data);
    if (res.error) return null;
    return parseHexBigInt(res.result);
  } catch {
    return null;
  }
}

/* ============================================================
 * Three-level simulation: eth_simulateV1 -> eth_call+estimateGas -> level 0
 * ============================================================ */

function normalizeTxForRpc(tx) {
  if (!tx || typeof tx !== 'object') return null;
  const callObj = {};
  if (typeof tx.from === 'string' && ADDRESS_RE.test(tx.from.trim())) {
    callObj.from = tx.from.trim();
  }
  if (typeof tx.to === 'string' && ADDRESS_RE.test(tx.to.trim())) {
    callObj.to = tx.to.trim();
  }
  const valueBig = toBigIntAmount(tx.value);
  if (valueBig !== null && valueBig > 0n) {
    callObj.value = `0x${valueBig.toString(16)}`;
  }
  const data = typeof tx.data === 'string' ? tx.data.trim() : typeof tx.input === 'string' ? tx.input.trim() : '';
  if (data && /^0x[0-9a-fA-F]*$/.test(data)) {
    callObj.data = data;
  }
  return { callObj, valueBig: valueBig || 0n };
}

function buildNativeChange(callObj, valueBig) {
  if (valueBig <= 0n || !callObj.to) return [];
  return [
    {
      kind: 'native',
      token: null,
      from: callObj.from ? callObj.from.toLowerCase() : null,
      to: callObj.to.toLowerCase(),
      amount: valueBig,
      tokenId: null,
      logIndex: null,
    },
  ];
}

function levelZeroUnavailable(message) {
  return {
    level: 0,
    ok: false,
    error:
      message ||
      'This request could not be simulated right now. An unavailable check is treated as blocked.',
    finding: 'CHECK_UNAVAILABLE',
    verdict: 'BLOCK',
    changes: [],
  };
}

/**
 * Simulate a transaction using a three-level strategy:
 *   Level 1: eth_simulateV1 (with sender balance overridden so gas never blocks simulation)
 *   Level 2: eth_call + eth_estimateGas (decoding Error(string) / Panic(uint256) reverts)
 *   Level 0: unavailable -> CHECK_UNAVAILABLE (BLOCK verdict, never ALLOW)
 *
 * Never throws. Never leaves unhandled rejections.
 * @param {{ from?: string, to?: string, value?: bigint | string | number, data?: string, input?: string }} tx
 * @returns {Promise<{
 *   level: 0 | 1 | 2,
 *   ok: boolean,
 *   error: string | null,
 *   changes: Array<any>,
 *   finding?: string,
 *   verdict?: string,
 *   gasEstimate?: bigint | null
 * }>}
 */
export async function simulate(tx) {
  try {
    const normalized = normalizeTxForRpc(tx);
    if (!normalized || (!normalized.callObj.to && !normalized.callObj.data)) {
      return levelZeroUnavailable('Transaction details are incomplete, so simulation could not run.');
    }

    const { callObj, valueBig } = normalized;

    // --- Level 1: eth_simulateV1 ---
    const blockStateCall = {
      calls: [callObj],
    };
    if (callObj.from) {
      blockStateCall.stateOverrides = {
        [callObj.from]: {
          balance: SIM_BALANCE_OVERRIDE_HEX,
        },
      };
    }

    const simRes = await rpc('eth_simulateV1', [
      {
        blockStateCalls: [blockStateCall],
        traceTransfers: true,
        validation: false,
      },
      'latest',
    ]);

    if (!simRes.error && Array.isArray(simRes.result) && simRes.result.length > 0) {
      const firstBlock = simRes.result[0];
      const firstCall =
        firstBlock && Array.isArray(firstBlock.calls) && firstBlock.calls.length > 0
          ? firstBlock.calls[0]
          : null;

      if (firstCall) {
        const ok = String(firstCall.status || '').toLowerCase() === '0x1';
        const transferChanges = decodeTransferLogs(firstCall.logs || []);
        const nativeChanges = buildNativeChange(callObj, valueBig);
        const changes = [...nativeChanges, ...transferChanges];

        if (!ok) {
          const revertData =
            typeof firstCall.returnData === 'string'
              ? firstCall.returnData
              : typeof firstCall.error?.data === 'string'
                ? firstCall.error.data
                : '';
          const decodedRevert = decodeRevertReason(revertData);
          return {
            level: 1,
            ok: false,
            error: decodedRevert || 'Simulation showed that this transaction would revert.',
            changes,
          };
        }

        const gasEstimate = parseHexBigInt(firstCall.gasUsed);
        return {
          level: 1,
          ok: true,
          error: null,
          changes,
          gasEstimate,
        };
      }
    }

    // --- Level 2: eth_call + eth_estimateGas fallback ---
    const [callRes, gasRes] = await Promise.all([
      rpc('eth_call', [callObj, 'latest']),
      rpc('eth_estimateGas', [callObj]),
    ]);

    const callUnavailable = Boolean(callRes.error && (callRes.code === undefined || callRes.code === 429 || callRes.code === 503));
    const gasUnavailable = Boolean(gasRes.error && (gasRes.code === undefined || gasRes.code === 429 || gasRes.code === 503));

    if (callUnavailable && gasUnavailable) {
      return levelZeroUnavailable(callRes.error);
    }

    if (!callRes.error) {
      const gasEstimate = gasRes.error ? null : parseHexBigInt(gasRes.result);
      return {
        level: 2,
        ok: true,
        error: null,
        changes: buildNativeChange(callObj, valueBig),
        gasEstimate,
      };
    }

    // eth_call returned an RPC execution error (e.g. revert)
    if (typeof callRes.code === 'number' && callRes.code !== 429 && callRes.code !== 503) {
      const decoded =
        decodeRevertReason(typeof callRes.result === 'string' ? callRes.result : '') ||
        callRes.error ||
        'Transaction would fail during simulation.';
      return {
        level: 2,
        ok: false,
        error: decoded,
        changes: [],
      };
    }

    // --- Level 0: both simulation paths failed ---
    return levelZeroUnavailable(callRes.error || gasRes.error);
  } catch {
    return levelZeroUnavailable();
  }
}
