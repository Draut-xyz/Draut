/**
 * Draut pure decoding module.
 * - Pure functions only: no network calls, no DOM, no storage.
 * - BigInt only for token/ETH amounts.
 * - Never uses parseFloat or Number.
 * - Every exported function returns a value for every input and never throws.
 */

const MAX_UINT256 = (1n << 256n) - 1n;
const UNLIMITED_UINT256_THRESHOLD = 1n << 250n;
const MAX_UINT160 = (1n << 160n) - 1n;
const UNLIMITED_UINT160_THRESHOLD = 1n << 152n;

/* ============================================================
 * Internal BigInt & string helpers (no parseFloat / Number)
 * ============================================================ */

/**
 * Convert a decimals argument into a non-negative BigInt (0..77).
 * @param {unknown} decimals
 * @returns {bigint}
 */
function toDecimals(decimals) {
  if (typeof decimals === 'bigint') {
    if (decimals >= 0n && decimals <= 77n) return decimals;
    return 18n;
  }
  if (typeof decimals === 'string' && /^\d+$/.test(decimals.trim())) {
    const val = BigInt(decimals.trim());
    if (val >= 0n && val <= 77n) return val;
    return 18n;
  }
  if (typeof decimals === 'number' && decimals >= 0 && decimals <= 77 && (decimals | 0) === decimals) {
    return BigInt(decimals);
  }
  return 18n;
}

/**
 * Compute 10n ** exp without floating-point arithmetic.
 * @param {bigint} exp
 * @returns {bigint}
 */
function pow10(exp) {
  let result = 1n;
  for (let i = 0n; i < exp; i += 1n) {
    result *= 10n;
  }
  return result;
}

/**
 * Insert thousands commas into a plain integer digit string.
 * @param {string} digits
 * @returns {string}
 */
function groupDigits(digits) {
  const negative = digits.startsWith('-');
  const body = negative ? digits.slice(1) : digits;
  const grouped = body.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return negative ? `-${grouped}` : grouped;
}

/**
 * Safely parse a raw integer (bigint, decimal string, or 0x hex string) into BigInt.
 * Returns null if unparseable.
 * @param {unknown} raw
 * @returns {bigint | null}
 */
function toBigInt(raw) {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number') {
    if (raw !== raw || raw === Infinity || raw === -Infinity) return null;
    const str = `${raw}`;
    if (/^-?\d+$/.test(str)) {
      try {
        return BigInt(str);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^-?0x[0-9a-fA-F]+$/.test(trimmed)) {
      try {
        if (trimmed.startsWith('-')) return -BigInt(trimmed.slice(1));
        return BigInt(trimmed);
      } catch {
        return null;
      }
    }
    if (/^-?\d+$/.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Format an integer unit count cleanly with commas for plain-language summaries.
 * @param {bigint | null} value
 * @returns {string}
 */
function formatIntegerSummary(value) {
  if (value === null) return 'an unknown amount';
  return groupDigits(value.toString());
}

/**
 * Safely format a unix timestamp in seconds as a readable UTC date string.
 * Never throws.
 * @param {unknown} raw
 * @returns {string | null}
 */
function formatTimestampUtc(raw) {
  const secs = toBigInt(raw);
  if (secs === null || secs <= 0n) return null;
  if (secs >= 253402300799n) return 'no limit in time';
  try {
    const msStr = (secs * 1000n).toString();
    const date = new Date(+msStr);
    if (date.toString() === 'Invalid Date') return null;
    return `${date.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
  } catch {
    return null;
  }
}

/* ============================================================
 * formatUnits & parseUnits (BigInt only)
 * ============================================================ */

/**
 * Format a base-unit integer value into a decimal string using BigInt only.
 * Returns "0" for invalid inputs; never throws.
 * @param {bigint | string | number} value
 * @param {bigint | string | number} [decimals=18]
 * @returns {string}
 */
export function formatUnits(value, decimals = 18) {
  try {
    const amount = toBigInt(value);
    if (amount === null) return '0';
    const dec = toDecimals(decimals);
    const negative = amount < 0n;
    const abs = negative ? -amount : amount;
    const base = pow10(dec);
    const whole = abs / base;
    if (dec === 0n) {
      return negative ? `-${whole.toString()}` : whole.toString();
    }
    const frac = abs % base;
    if (frac === 0n) {
      return negative ? `-${whole.toString()}` : whole.toString();
    }
    const padLen = +dec.toString();
    const fracStr = frac.toString().padStart(padLen, '0').replace(/0+$/, '');
    const out = `${whole.toString()}.${fracStr}`;
    return negative ? `-${out}` : out;
  } catch {
    return '0';
  }
}

/**
 * Parse a decimal amount string into base-unit BigInt using string math and BigInt only.
 * Returns null if the input cannot be parsed; never throws.
 * @param {string | bigint} text
 * @param {bigint | string | number} [decimals=18]
 * @returns {bigint | null}
 */
export function parseUnits(text, decimals = 18) {
  try {
    if (typeof text === 'bigint') {
      return text * pow10(toDecimals(decimals));
    }
    if (typeof text !== 'string') return null;

    const cleaned = text.trim().replace(/,/g, '');
    if (!cleaned) return null;

    const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(cleaned);
    if (!match) return null;

    const sign = match[1] === '-' ? -1n : 1n;
    const wholePart = match[2] || '0';
    const fracPart = match[3] || match[4] || '';
    const dec = toDecimals(decimals);
    const decLen = +dec.toString();

    if (decLen === 0) {
      return sign * BigInt(wholePart);
    }

    const fracPadded =
      fracPart.length >= decLen
        ? fracPart.slice(0, decLen)
        : fracPart.padEnd(decLen, '0');

    const base = pow10(dec);
    const total = BigInt(wholePart) * base + BigInt(fracPadded || '0');
    return sign * total;
  } catch {
    return null;
  }
}

/* ============================================================
 * parseInput
 * ============================================================ */

/**
 * Classify user input into { kind, value }.
 * kind is one of: "address", "txhash", "link", "tx", "typed", "unknown".
 * Never throws.
 * @param {unknown} text
 * @returns {{ kind: 'address' | 'txhash' | 'link' | 'tx' | 'typed' | 'unknown', value: any }}
 */
export function parseInput(text) {
  try {
    if (typeof text !== 'string') {
      return { kind: 'unknown', value: null };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return { kind: 'unknown', value: '' };
    }

    if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
      return { kind: 'address', value: trimmed };
    }

    if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
      return { kind: 'txhash', value: trimmed };
    }

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const isTyped =
            (obj.domain && typeof obj.domain === 'object' && obj.message && typeof obj.message === 'object') ||
            (typeof obj.primaryType === 'string' && obj.types && typeof obj.types === 'object');
          if (isTyped) {
            return { kind: 'typed', value: obj };
          }

          const txObj =
            obj.method === 'eth_sendTransaction' && Array.isArray(obj.params) && obj.params[0]
              ? obj.params[0]
              : obj;

          if (txObj && typeof txObj === 'object' && !Array.isArray(txObj)) {
            const keys = Object.keys(txObj);
            const hasTxKey = keys.some((k) =>
              [
                'to',
                'from',
                'data',
                'input',
                'value',
                'gas',
                'gasLimit',
                'nonce',
                'maxFeePerGas',
                'chainId',
              ].includes(k)
            );
            if (hasTxKey) {
              return { kind: 'tx', value: txObj };
            }
          }
        }
      } catch {
        return { kind: 'unknown', value: trimmed };
      }
      return { kind: 'unknown', value: trimmed };
    }

    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.hostname) {
          return { kind: 'link', value: trimmed };
        }
      } catch {
        return { kind: 'unknown', value: trimmed };
      }
    }

    // Bare hostname or hostname/path without scheme.
    if (
      !/\s/.test(trimmed) &&
      /^[^\s/@:]+\.[^\s/:]+(?:\/.*)?$/i.test(trimmed) &&
      !trimmed.includes('..')
    ) {
      try {
        const candidate = new URL(`https://${trimmed}`);
        if (candidate.hostname && candidate.hostname.includes('.')) {
          return { kind: 'link', value: trimmed };
        }
      } catch {
        return { kind: 'unknown', value: trimmed };
      }
    }

    return { kind: 'unknown', value: trimmed };
  } catch {
    return { kind: 'unknown', value: null };
  }
}

/* ============================================================
 * decodeCalldata (manual 32-byte ABI word decoding)
 * ============================================================ */

function readWord(argsHex, index) {
  const start = index * 64;
  if (argsHex.length < start + 64) return '';
  return argsHex.slice(start, start + 64);
}

function wordToAddress(word) {
  if (!word || word.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(word)) return '';
  return `0x${word.slice(24, 64)}`;
}

function wordToUint(word) {
  if (!word || word.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(word)) return null;
  try {
    return BigInt(`0x${word}`);
  } catch {
    return null;
  }
}

function wordToBool(word) {
  const n = wordToUint(word);
  if (n === null) return null;
  return n !== 0n;
}

function shortAddr(addr) {
  if (typeof addr !== 'string' || addr.length < 10) return addr || 'unknown';
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

const SELECTOR_DECODERS = {
  '0x095ea7b3': {
    name: 'approve(address,uint256)',
    decode(argsHex) {
      const spender = wordToAddress(readWord(argsHex, 0));
      const amount = wordToUint(readWord(argsHex, 1));
      if (!spender || amount === null) {
        return {
          args: { raw: argsHex },
          summary: 'Calls approve(address,uint256), but its arguments are incomplete or malformed.',
        };
      }
      const unlimited = amount >= UNLIMITED_UINT256_THRESHOLD;
      let summary;
      if (unlimited) {
        summary = `Lets ${shortAddr(spender)} move an unlimited amount of this token from your wallet, with no limit in time.`;
      } else if (amount === 0n) {
        summary = `Removes permission for ${shortAddr(spender)} to move this token from your wallet.`;
      } else {
        summary = `Lets ${shortAddr(spender)} move up to ${formatIntegerSummary(amount)} base units of this token from your wallet, with no limit in time.`;
      }
      return {
        args: { spender, amount, unlimited },
        summary,
      };
    },
  },
  '0xa22cb465': {
    name: 'setApprovalForAll(address,bool)',
    decode(argsHex) {
      const operator = wordToAddress(readWord(argsHex, 0));
      const approved = wordToBool(readWord(argsHex, 1));
      if (!operator || approved === null) {
        return {
          args: { raw: argsHex },
          summary: 'Calls setApprovalForAll(address,bool), but its arguments are incomplete or malformed.',
        };
      }
      const summary = approved
        ? `Lets ${shortAddr(operator)} move every NFT in this collection from your wallet, with no limit in time.`
        : `Removes permission for ${shortAddr(operator)} to move NFTs in this collection.`;
      return {
        args: { operator, approved },
        summary,
      };
    },
  },
  '0x23b872dd': {
    name: 'transferFrom(address,address,uint256)',
    decode(argsHex) {
      const from = wordToAddress(readWord(argsHex, 0));
      const to = wordToAddress(readWord(argsHex, 1));
      const amount = wordToUint(readWord(argsHex, 2));
      if (!from || !to || amount === null) {
        return {
          args: { raw: argsHex },
          summary: 'Calls transferFrom(address,address,uint256), but its arguments are incomplete or malformed.',
        };
      }
      return {
        args: { from, to, amount },
        summary: `Moves ${formatIntegerSummary(amount)} base units (or token ID ${amount.toString()}) from ${shortAddr(from)} to ${shortAddr(to)}.`,
      };
    },
  },
  '0x42842e0e': {
    name: 'safeTransferFrom(address,address,uint256)',
    decode(argsHex) {
      const from = wordToAddress(readWord(argsHex, 0));
      const to = wordToAddress(readWord(argsHex, 1));
      const tokenId = wordToUint(readWord(argsHex, 2));
      if (!from || !to || tokenId === null) {
        return {
          args: { raw: argsHex },
          summary: 'Calls safeTransferFrom(address,address,uint256), but its arguments are incomplete or malformed.',
        };
      }
      return {
        args: { from, to, tokenId },
        summary: `Transfers NFT #${tokenId.toString()} from ${shortAddr(from)} to ${shortAddr(to)}.`,
      };
    },
  },
  '0xa9059cbb': {
    name: 'transfer(address,uint256)',
    decode(argsHex) {
      const to = wordToAddress(readWord(argsHex, 0));
      const amount = wordToUint(readWord(argsHex, 1));
      if (!to || amount === null) {
        return {
          args: { raw: argsHex },
          summary: 'Calls transfer(address,uint256), but its arguments are incomplete or malformed.',
        };
      }
      return {
        args: { to, amount },
        summary: `Sends ${formatIntegerSummary(amount)} base units of this token directly to ${shortAddr(to)}.`,
      };
    },
  },
  '0x2e1a7d4d': {
    name: 'withdraw(uint256)',
    decode(argsHex) {
      const amount = wordToUint(readWord(argsHex, 0));
      if (amount === null) {
        return {
          args: { raw: argsHex },
          summary: 'Calls withdraw(uint256), but its amount argument is incomplete or malformed.',
        };
      }
      return {
        args: { amount },
        summary: `Unwraps ${formatUnits(amount, 18)} ETH worth of wrapped tokens back to plain ETH.`,
      };
    },
  },
  '0xd0e30db0': {
    name: 'deposit()',
    decode() {
      return {
        args: {},
        summary: 'Wraps any ETH attached to this transaction into wrapped ETH tokens.',
      };
    },
  },
};

/**
 * Decode transaction calldata manually in 32-byte words.
 * Never guesses unknown selectors. Never throws.
 * @param {unknown} data
 * @returns {{ selector: string, name: string, args: Record<string, any>, summary: string }}
 */
export function decodeCalldata(data) {
  try {
    const raw = typeof data === 'string' ? data.trim() : '';
    if (!raw || raw === '0x' || raw === '0X') {
      return {
        selector: '0x',
        name: 'ETH transfer',
        args: {},
        summary: 'Sends plain ETH directly to the recipient with no contract call data.',
      };
    }

    const normalized = raw.startsWith('0x') || raw.startsWith('0X') ? `0x${raw.slice(2)}` : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]+$/.test(normalized) || normalized.length < 10) {
      return {
        selector: normalized.slice(0, 10).toLowerCase(),
        name: 'unknown',
        args: { raw: normalized },
        summary: `Calldata (${normalized.slice(0, 10)}) is malformed or too short to recognise.`,
      };
    }

    const selector = normalized.slice(0, 10).toLowerCase();
    const argsHex = normalized.slice(10);
    const entry = SELECTOR_DECODERS[selector];

    if (!entry) {
      return {
        selector,
        name: 'unknown',
        args: { raw: argsHex },
        summary: `Function selector ${selector} is not recognised.`,
      };
    }

    const decoded = entry.decode(argsHex);
    return {
      selector,
      name: entry.name,
      args: decoded.args,
      summary: decoded.summary,
    };
  } catch {
    return {
      selector: '',
      name: 'unknown',
      args: {},
      summary: 'Calldata could not be decoded.',
    };
  }
}

/* ============================================================
 * decodeTypedData
 * ============================================================ */

/**
 * Decode an EIP-712 typed-data payload (object or JSON string).
 * Recognises Permit, Permit2 (PermitSingle / PermitBatch), Seaport orders, and generic EIP-712.
 * Always reports chainId from the domain. Never throws.
 * @param {unknown} json
 * @returns {{
 *   family: 'Permit' | 'Permit2' | 'Seaport' | 'EIP-712' | 'unknown',
 *   spender: string | null,
 *   amount: string | bigint | null,
 *   deadline: string | bigint | null,
 *   chainId: string | bigint | number | null,
 *   summary: string,
 *   raw?: Record<string, any>
 * }}
 */
export function decodeTypedData(json) {
  try {
    let parsed = null;
    if (typeof json === 'string') {
      try {
        const obj = JSON.parse(json);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
      } catch {
        parsed = null;
      }
    } else if (json && typeof json === 'object' && !Array.isArray(json)) {
      parsed = json;
    }

    if (!parsed) {
      return {
        family: 'unknown',
        spender: null,
        amount: null,
        deadline: null,
        chainId: null,
        summary: 'Typed data could not be read as a JSON object.',
        raw: {},
      };
    }

    const domain = parsed.domain && typeof parsed.domain === 'object' ? parsed.domain : {};
    const msg = parsed.message && typeof parsed.message === 'object' ? parsed.message : {};
    const primaryType = typeof parsed.primaryType === 'string' ? parsed.primaryType : '';
    const domainName = typeof domain.name === 'string' ? domain.name : '';
    const domainNameLower = domainName.toLowerCase();

    const chainIdBig = toBigInt(domain.chainId);
    const chainId = chainIdBig !== null ? chainIdBig.toString() : null;
    const chainNote =
      chainId !== null
        ? chainId === '4663'
          ? ' on Robinhood Chain (4663)'
          : ` on chain ${chainId} (not Robinhood Chain 4663)`
        : ' (no chainId stated in domain)';

    // Permit2: PermitSingle, PermitBatch, PermitTransferFrom, PermitBatchTransferFrom
    if (
      domainNameLower.includes('permit2') ||
      primaryType === 'PermitSingle' ||
      primaryType === 'PermitBatch' ||
      primaryType === 'PermitTransferFrom' ||
      primaryType === 'PermitBatchTransferFrom'
    ) {
      const spender = typeof msg.spender === 'string' ? msg.spender : null;
      let amount = null;
      let amountText = 'an unspecified amount';
      let deadline = null;

      if (msg.details && typeof msg.details === 'object' && !Array.isArray(msg.details)) {
        const amtBig = toBigInt(msg.details.amount);
        if (amtBig !== null) {
          amount = amtBig;
          amountText =
            amtBig >= UNLIMITED_UINT160_THRESHOLD
              ? 'an unlimited amount'
              : `${formatIntegerSummary(amtBig)} base units`;
        }
        deadline = toBigInt(msg.details.expiration ?? msg.sigDeadline);
      } else if (Array.isArray(msg.details)) {
        amount = `${msg.details.length} token allowance(s)`;
        amountText = `${msg.details.length} token allowance(s)`;
        deadline = toBigInt(msg.sigDeadline);
      } else if (msg.permitted && typeof msg.permitted === 'object' && !Array.isArray(msg.permitted)) {
        const amtBig = toBigInt(msg.permitted.amount);
        if (amtBig !== null) {
          amount = amtBig;
          amountText =
            amtBig >= UNLIMITED_UINT256_THRESHOLD
              ? 'an unlimited amount'
              : `${formatIntegerSummary(amtBig)} base units`;
        }
        deadline = toBigInt(msg.deadline ?? msg.sigDeadline);
      } else if (Array.isArray(msg.permitted)) {
        amount = `${msg.permitted.length} token transfer(s)`;
        amountText = `${msg.permitted.length} token transfer(s)`;
        deadline = toBigInt(msg.deadline ?? msg.sigDeadline);
      } else {
        deadline = toBigInt(msg.sigDeadline ?? msg.deadline);
      }

      const deadlineText = formatTimestampUtc(deadline);
      return {
        family: 'Permit2',
        spender,
        amount,
        deadline,
        chainId,
        summary: `Permit2 signature lets ${spender ? shortAddr(spender) : 'an unspecified spender'} move ${amountText}${deadlineText ? ` until ${deadlineText}` : ''}${chainNote}.`,
      };
    }

    // EIP-2612 / DAI-style Permit
    if (
      primaryType === 'Permit' ||
      (domainNameLower.includes('permit') && typeof msg.spender === 'string')
    ) {
      const spender = typeof msg.spender === 'string' ? msg.spender : null;
      let amount = null;
      let amountText = 'an unspecified amount';

      if (msg.allowed === true) {
        amount = MAX_UINT256;
        amountText = 'an unlimited amount';
      } else if (msg.allowed === false) {
        amount = 0n;
        amountText = '0 (removes allowance)';
      } else {
        const amtBig = toBigInt(msg.value ?? msg.amount);
        if (amtBig !== null) {
          amount = amtBig;
          amountText =
            amtBig >= UNLIMITED_UINT256_THRESHOLD
              ? 'an unlimited amount'
              : amtBig === 0n
                ? '0 (removes allowance)'
                : `${formatIntegerSummary(amtBig)} base units`;
        }
      }

      const deadline = toBigInt(msg.deadline ?? msg.expiry);
      const deadlineText = formatTimestampUtc(deadline);
      return {
        family: 'Permit',
        spender,
        amount,
        deadline,
        chainId,
        summary: `Permit signature lets ${spender ? shortAddr(spender) : 'an unspecified spender'} spend ${amountText}${deadlineText ? ` until ${deadlineText}` : ''}${chainNote}.`,
      };
    }

    // Seaport orders
    if (
      domainNameLower.includes('seaport') ||
      primaryType === 'OrderComponents' ||
      primaryType === 'Order' ||
      (Array.isArray(msg.offer) && Array.isArray(msg.consideration))
    ) {
      const offerCount = Array.isArray(msg.offer) ? msg.offer.length : 0;
      const consCount = Array.isArray(msg.consideration) ? msg.consideration.length : 0;
      const spender =
        typeof domain.verifyingContract === 'string'
          ? domain.verifyingContract
          : typeof msg.zone === 'string'
            ? msg.zone
            : null;
      const deadline = toBigInt(msg.endTime);
      const deadlineText = formatTimestampUtc(deadline);
      const amount = `${offerCount} offered item(s) for ${consCount} consideration item(s)`;
      return {
        family: 'Seaport',
        spender,
        amount,
        deadline,
        chainId,
        summary: `Seaport order offers ${offerCount} item(s) in exchange for ${consCount} item(s)${deadlineText ? ` until ${deadlineText}` : ''}${chainNote}.`,
      };
    }

    // Generic recognized EIP-712 message
    if (primaryType && parsed.domain && typeof parsed.domain === 'object' && parsed.message && typeof parsed.message === 'object') {
      const spender =
        typeof msg.spender === 'string'
          ? msg.spender
          : typeof msg.operator === 'string'
            ? msg.operator
            : typeof msg.to === 'string'
              ? msg.to
              : null;
      const amount = toBigInt(msg.amount ?? msg.value);
      const deadline = toBigInt(msg.deadline ?? msg.expiration ?? msg.expiry);
      return {
        family: 'EIP-712',
        spender,
        amount,
        deadline,
        chainId,
        summary: `Generic EIP-712 signature (${primaryType})${domainName ? ` for ${domainName}` : ''}${chainNote}.`,
      };
    }

    // Unknown family — return raw fields plainly
    return {
      family: 'unknown',
      spender: null,
      amount: null,
      deadline: null,
      chainId,
      summary: `Unrecognised typed-data family${primaryType ? ` (${primaryType})` : ''}${chainNote}. Review the raw fields carefully.`,
      raw: parsed,
    };
  } catch {
    return {
      family: 'unknown',
      spender: null,
      amount: null,
      deadline: null,
      chainId: null,
      summary: 'Typed data could not be decoded.',
      raw: {},
    };
  }
}

/* ============================================================
 * classifyLink (RFC 3492 Punycode decoder + mixed script check)
 * ============================================================ */

const PUNY_BASE = 36;
const PUNY_TMIN = 1;
const PUNY_TMAX = 26;
const PUNY_SKEW = 38;
const PUNY_DAMP = 700;
const PUNY_INITIAL_BIAS = 72;
const PUNY_INITIAL_N = 128;

function adaptBias(delta, numPoints, firstTime) {
  let d = firstTime ? Math.floor(delta / PUNY_DAMP) : Math.floor(delta / 2);
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > Math.floor(((PUNY_BASE - PUNY_TMIN) * PUNY_TMAX) / 2)) {
    d = Math.floor(d / (PUNY_BASE - PUNY_TMIN));
    k += PUNY_BASE;
  }
  return k + Math.floor(((PUNY_BASE - PUNY_TMIN + 1) * d) / (d + PUNY_SKEW));
}

function decodeDigit(code) {
  if (code >= 48 && code <= 57) return code - 22; // 0-9 -> 26-35
  if (code >= 65 && code <= 90) return code - 65; // A-Z -> 0-25
  if (code >= 97 && code <= 122) return code - 97; // a-z -> 0-25
  return PUNY_BASE;
}

/**
 * Pure-JS RFC 3492 Punycode decoder for a single label without "xn--".
 * @param {string} input
 * @returns {string}
 */
function decodePunycodeLabel(input) {
  const output = [];
  const basicEnd = input.lastIndexOf('-');
  if (basicEnd > 0) {
    for (let j = 0; j < basicEnd; j += 1) {
      output.push(input.charCodeAt(j));
    }
  }

  let n = PUNY_INITIAL_N;
  let bias = PUNY_INITIAL_BIAS;
  let i = 0;
  let index = basicEnd > 0 ? basicEnd + 1 : 0;

  while (index < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = PUNY_BASE; ; k += PUNY_BASE) {
      if (index >= input.length) return `xn--${input}`;
      const digit = decodeDigit(input.charCodeAt(index++));
      if (digit >= PUNY_BASE) return `xn--${input}`;
      i += digit * w;
      const t = k <= bias ? PUNY_TMIN : k >= bias + PUNY_TMAX ? PUNY_TMAX : k - bias;
      if (digit < t) break;
      w *= PUNY_BASE - t;
    }

    const outLen = output.length + 1;
    bias = adaptBias(i - oldi, outLen, oldi === 0);
    n += Math.floor(i / outLen);
    i %= outLen;
    output.splice(i, 0, n);
    i += 1;
  }

  try {
    return String.fromCodePoint(...output);
  } catch {
    return `xn--${input}`;
  }
}

function decodeHostname(host) {
  return host
    .split('.')
    .map((label) => {
      if (label.startsWith('xn--')) {
        return decodePunycodeLabel(label.slice(4));
      }
      return label;
    })
    .join('.');
}

const SCRIPT_TESTS = [
  ['Latin', /\p{Script=Latin}/u],
  ['Cyrillic', /\p{Script=Cyrillic}/u],
  ['Greek', /\p{Script=Greek}/u],
  ['Armenian', /\p{Script=Armenian}/u],
  ['Hebrew', /\p{Script=Hebrew}/u],
  ['Arabic', /\p{Script=Arabic}/u],
  ['Han', /\p{Script=Han}/u],
  ['Hiragana', /\p{Script=Hiragana}/u],
  ['Katakana', /\p{Script=Katakana}/u],
  ['Hangul', /\p{Script=Hangul}/u],
  ['Cherokee', /\p{Script=Cherokee}/u],
  ['Devanagari', /\p{Script=Devanagari}/u],
];

function detectScripts(text) {
  const found = [];
  for (const [name, regex] of SCRIPT_TESTS) {
    if (regex.test(text)) found.push(name);
  }
  return found;
}

/**
 * Inspect a URL or hostname for punycode, mixed scripts, and combining marks.
 * Uses the URL API and a pure-JS RFC 3492 decoder. Never throws.
 * @param {unknown} input
 * @returns {{ host: string, punycode: boolean, decoded: string, mixedScript: boolean, hasCombiningMark: boolean, note: string }}
 */
export function classifyLink(input) {
  try {
    if (typeof input !== 'string' || !input.trim()) {
      return {
        host: '',
        punycode: false,
        decoded: '',
        mixedScript: false,
        hasCombiningMark: false,
        note: 'Not a valid link or hostname.',
      };
    }

    const raw = input.trim();
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let parsed;
    try {
      parsed = new URL(withScheme);
    } catch {
      return {
        host: '',
        punycode: false,
        decoded: '',
        mixedScript: false,
        hasCombiningMark: false,
        note: 'Not a valid link or hostname.',
      };
    }

    const host = parsed.hostname.toLowerCase();
    if (!host) {
      return {
        host: '',
        punycode: false,
        decoded: '',
        mixedScript: false,
        hasCombiningMark: false,
        note: 'Not a valid link or hostname.',
      };
    }

    const labels = host.split('.');
    const punycode = labels.some((label) => label.startsWith('xn--'));
    const decoded = punycode ? decodeHostname(host) : host;

    // Check scripts across decoded host (ignoring dots/digits/hyphens automatically via \p{Script=...})
    const scripts = detectScripts(decoded);
    const mixedScript = scripts.length > 1;
    const hasCombiningMark = /\p{M}/u.test(decoded) || /\p{M}/u.test(raw);

    let note;
    if (mixedScript) {
      const nonLatin = scripts.filter((s) => s !== 'Latin');
      note =
        nonLatin.length > 0
          ? `${decoded} uses ${nonLatin.join(' and ')} letters alongside Latin characters that can look identical.`
          : `${decoded} mixes ${scripts.join(' and ')} scripts.`;
    } else if (hasCombiningMark) {
      note = `${decoded} carries a combining mark that can visually alter letters.`;
    } else if (punycode) {
      note = `${host} is a punycode domain that decodes to ${decoded}.`;
    } else {
      note = `${host} uses a plain single-script hostname with no punycode or combining marks.`;
    }

    return {
      host,
      punycode,
      decoded,
      mixedScript,
      hasCombiningMark,
      note,
    };
  } catch {
    return {
      host: '',
      punycode: false,
      decoded: '',
      mixedScript: false,
      hasCombiningMark: false,
      note: 'Not a valid link or hostname.',
    };
  }
}
