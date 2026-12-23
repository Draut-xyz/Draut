/**
 * Draut verdict presentation seam.
 * Reuses the existing verdict styles from css/pages.css — defines no colours of its own.
 * Replaced with the full rules engine in a later prompt.
 */

import { el } from './ui.js';

export const FINDINGS = Object.freeze({
  SECRET_PASTED: Object.freeze({
    severity: 'block',
    title: 'Seed phrase or private key detected',
    body: 'This input looks like a recovery phrase or private key. Draut cleared it without parsing, storing, or sending it. If you pasted it on a live site, move your funds to a new wallet right away.',
  }),
  LISTED_PHISHING: Object.freeze({
    severity: 'block',
    title: 'Matched the mirrored phishing list',
    body: 'This domain or address appears on MetaMask’s public phishing list mirrored locally by Draut. Do not connect your wallet or sign anything from this source.',
  }),
  LISTED_DRAUT: Object.freeze({
    severity: 'block',
    title: 'Matched Draut’s threat list',
    body: 'This domain or address appears on Draut’s reviewed threat list. Stop and verify the destination through an independent source before interacting with it.',
  }),
  CHECK_UNAVAILABLE: Object.freeze({
    severity: 'block',
    title: 'Required check could not finish',
    body: 'Draut could not load the threat list or read required chain state to finish checking this request. Treat the request as unverified and retry before signing.',
  }),
  UNLIMITED_APPROVAL: Object.freeze({
    severity: 'block',
    title: 'Unlimited token approval',
    body: 'This request gives a spender permission to move your entire balance of a token without asking again. Only grant an unlimited allowance if you fully trust and have verified the contract.',
  }),
  SET_APPROVAL_FOR_ALL: Object.freeze({
    severity: 'block',
    title: 'Full NFT collection approval',
    body: 'This request grants an operator permission to transfer every item you hold in an NFT collection. Confirm the operator contract independently before signing.',
  }),
  WRONG_CHAIN: Object.freeze({
    severity: 'block',
    title: 'Wrong network for this request',
    body: 'The request targets a chain other than Robinhood Chain (4663). Do not sign a transaction or signature built for a different network.',
  }),
  LOOKALIKE_DOMAIN: Object.freeze({
    severity: 'block',
    title: 'Lookalike or punycode domain',
    body: 'This hostname uses punycode, mixed scripts, or deceptive spelling to imitate a known site. Close the tab and navigate to the official address directly.',
  }),
  LOOKALIKE_ADDRESS: Object.freeze({
    severity: 'warn',
    title: 'Lookalike address warning',
    body: 'This address shares a prefix and suffix pattern that can be used in address-poisoning attacks. Compare every single character against the full recipient before sending.',
  }),
  LARGE_APPROVAL: Object.freeze({
    severity: 'warn',
    title: 'Large token allowance',
    body: 'This approval allows a spender to move a large amount of tokens relative to what is typically needed for a single action. Consider capping the allowance to the exact amount required.',
  }),
  LONG_DEADLINE: Object.freeze({
    severity: 'warn',
    title: 'Long or open-ended deadline',
    body: 'This signature remains valid for a long window, giving the spender time to execute it later under different conditions. Only sign if you expect and understand that window.',
  }),
  NEW_CONTRACT: Object.freeze({
    severity: 'warn',
    title: 'Unfamiliar or recently deployed contract',
    body: 'This address appears to be a contract with little observed history on Robinhood Chain. Verify its source and deployment through an independent source before interacting.',
  }),
  DELEGATED_EOA: Object.freeze({
    severity: 'warn',
    title: 'Account has delegated code',
    body: 'This address has contract code attached to an externally owned account. Actions routed to it may execute custom logic beyond a plain ETH transfer.',
  }),
  UNKNOWN_SELECTOR: Object.freeze({
    severity: 'warn',
    title: 'Unrecognized contract function',
    body: 'Draut does not have a decoder entry for this 4-byte function selector and cannot explain what it does in plain words. Do not sign blindly if you did not inspect the contract source.',
  }),
  ORDINARY_TRANSFER: Object.freeze({
    severity: 'note',
    title: 'Ordinary ETH transfer',
    body: 'This looks like a plain ETH transfer with no contract calldata attached. Always verify the full recipient address and exact amount in your wallet before sending.',
  }),
  VERIFIED_TOKEN: Object.freeze({
    severity: 'note',
    title: 'Recognized token metadata',
    body: 'Draut read matching metadata for this token contract on Robinhood Chain. Recognition does not guarantee a project is trustworthy or safe.',
  }),
});

const VERDICT_META = Object.freeze({
  BLOCK: {
    cardClass: 'verdict-card verdict-card-block',
    tagClass: 'verdict-tag verdict-tag-block',
    label: 'Block',
    defaultTitle: 'Stop and review carefully',
  },
  WARN: {
    cardClass: 'verdict-card verdict-card-warn',
    tagClass: 'verdict-tag verdict-tag-warn',
    label: 'Warn',
    defaultTitle: 'Worth a second look',
  },
  ALLOW: {
    cardClass: 'verdict-card verdict-card-allow',
    tagClass: 'verdict-tag verdict-tag-allow',
    label: 'Allow',
    defaultTitle: 'Nothing flagged',
  },
});

/**
 * Normalize verdict string to BLOCK | WARN | ALLOW.
 * @param {string} raw
 * @returns {'BLOCK' | 'WARN' | 'ALLOW'}
 */
export function normalizeVerdict(raw) {
  const upper = String(raw || '').toUpperCase();
  if (upper === 'BLOCK') return 'BLOCK';
  if (upper === 'WARN') return 'WARN';
  return 'ALLOW';
}

/**
 * Render a standalone verdict badge using existing css/pages.css classes.
 * @param {string} verdict
 * @returns {HTMLElement}
 */
export function renderVerdictBadge(verdict) {
  const level = normalizeVerdict(verdict);
  const meta = VERDICT_META[level];
  return el('span', { class: meta.tagClass, text: meta.label });
}

/**
 * Get card and tag classes for a verdict level.
 * @param {string} verdict
 */
export function getVerdictClasses(verdict) {
  const level = normalizeVerdict(verdict);
  return VERDICT_META[level];
}

/**
 * Compute an overall verdict level from a findings list.
 * Each finding may carry level: 'BLOCK' | 'WARN' | 'INFO'.
 * @param {Array<{ level: string, text: string }>} findings
 * @returns {'BLOCK' | 'WARN' | 'ALLOW'}
 */
export function computeVerdict(findings) {
  if (!Array.isArray(findings) || findings.length === 0) return 'ALLOW';
  if (findings.some((f) => String(f.level || '').toUpperCase() === 'BLOCK')) return 'BLOCK';
  if (findings.some((f) => String(f.level || '').toUpperCase() === 'WARN')) return 'WARN';
  return 'ALLOW';
}
