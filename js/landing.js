/**
 * Draut landing page logic.
 * - Secret guard prevents storing/navigating with seed phrases or private keys.
 * - Stores validated payloads under sessionStorage key "draut.pending" and goes to check.html.
 * - Exports setThreatCount(n) and listens for window "draut:threatcount" events.
 */

import { qs, qsa, logoMark } from './ui.js';
import { initThreatCount } from './threats.js';

export const PENDING_STORAGE_KEY = 'draut.pending';
export const SECRET_WARNING =
  'This looks like a secret. Never paste seed phrases or private keys anywhere.';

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
  'copycat-link': 'https://robinh00d-claim.example/airdrop',
  'ordinary-payment': JSON.stringify(
    {
      chainId: 4663,
      to: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
      value: '0x0de0b6b3a7640000',
      data: '0x',
    },
    null,
    2
  ),
});

/**
 * Return true if the pasted text looks like a 12- or 24-word lowercase seed phrase
 * or a 64-character hex private key (with or without leading 0x).
 * @param {string} raw
 * @returns {boolean}
 */
export function looksLikeSecret(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  // 64 hex characters, with or without 0x prefix.
  const withoutPrefix = /^0x/i.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]{64}$/.test(withoutPrefix)) {
    return true;
  }

  // 12 or 24 lowercase alphabetic words.
  const words = trimmed.split(/\s+/);
  if (words.length === 12 || words.length === 24) {
    if (words.every((w) => /^[a-z]{2,16}$/.test(w))) {
      return true;
    }
  }

  return false;
}

const numberFormatter = new Intl.NumberFormat('en-US');
let threatCountValue = null;
let threatAnimFrame = 0;

/**
 * Animate all [data-threat-count] elements up to `n`.
 * Keeps showing an em dash until a valid non-negative number arrives.
 * @param {number} n
 */
export function setThreatCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return;
  if (typeof document === 'undefined') return;

  const target = Math.floor(n);
  const nodes = qsa('[data-threat-count]');
  if (nodes.length === 0) return;

  if (threatAnimFrame && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(threatAnimFrame);
    threatAnimFrame = 0;
  }

  const startValue = threatCountValue === null ? 0 : threatCountValue;
  threatCountValue = target;

  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (reducedMotion || startValue === target || typeof requestAnimationFrame !== 'function') {
    const formatted = numberFormatter.format(target);
    for (const node of nodes) {
      node.textContent = formatted;
    }
    return;
  }

  const duration = 640;
  const startTime = performance.now();

  function tick(now) {
    const elapsed = now - startTime;
    const progress = Math.min(1, elapsed / duration);
    // Ease-out cubic for a calm settle.
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = Math.round(startValue + (target - startValue) * eased);
    const formatted = numberFormatter.format(current);

    for (const node of nodes) {
      node.textContent = formatted;
    }

    if (progress < 1) {
      threatAnimFrame = requestAnimationFrame(tick);
    } else {
      threatAnimFrame = 0;
    }
  }

  threatAnimFrame = requestAnimationFrame(tick);
}

/**
 * Show or clear an inline message below a form input.
 * @param {Element | null} errorEl
 * @param {string} message
 */
function setFormError(errorEl, message) {
  if (!errorEl) return;
  errorEl.textContent = '';
  if (!message) return;

  const bar = document.createElement('span');
  bar.className = 'check-error-bar';
  bar.textContent = message;
  errorEl.appendChild(bar);
}

/**
 * Guard, store pending request under "draut.pending", and navigate to check.html.
 * @param {string} value
 * @param {HTMLInputElement | null} inputEl
 * @param {Element | null} errorEl
 * @returns {boolean}
 */
function submitPayload(value, inputEl, errorEl) {
  const text = typeof value === 'string' ? value.trim() : '';

  if (!text) {
    setFormError(errorEl, 'Paste a transaction, signature request, link, or address first.');
    if (inputEl) inputEl.focus();
    return false;
  }

  if (looksLikeSecret(text)) {
    if (inputEl) {
      inputEl.value = '';
      inputEl.focus();
    }
    setFormError(errorEl, SECRET_WARNING);
    return false;
  }

  setFormError(errorEl, '');

  try {
    sessionStorage.setItem(PENDING_STORAGE_KEY, text);
  } catch {
    setFormError(errorEl, 'Could not save your request in this browser session. Check storage settings.');
    return false;
  }

  window.location.href = 'check.html';
  return true;
}

function initLanding() {
  // Mount oversized hero watermark mark.
  const watermark = qs('[data-hero-watermark]');
  if (watermark) {
    watermark.replaceChildren(logoMark(420));
  }

  // Wire all check forms (hero and final CTA).
  for (const form of qsa('[data-check-form]')) {
    const input = /** @type {HTMLInputElement | null} */ (qs('[data-check-input]', form));
    const errorEl = qs('[data-check-error]', form);

    if (input) {
      input.addEventListener('input', () => {
        if (errorEl && errorEl.textContent) {
          setFormError(errorEl, '');
        }
      });
    }

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitPayload(input ? input.value : '', input, errorEl);
    });
  }

  // Wire sample request pills using the hero form's error target.
  const heroForm = qs('#hero-check-form');
  const heroInput = /** @type {HTMLInputElement | null} */ (
    heroForm ? qs('[data-check-input]', heroForm) : null
  );
  const heroError = heroForm ? qs('[data-check-error]', heroForm) : null;

  for (const button of qsa('[data-sample]')) {
    button.addEventListener('click', () => {
      const key = button.getAttribute('data-sample') || '';
      const payload = SAMPLES[key];
      if (!payload) return;
      submitPayload(payload, heroInput, heroError);
    });
  }

  // Listen for live threat count updates. Never hard-code a number.
  window.addEventListener('draut:threatcount', (event) => {
    const detail = event && 'detail' in event ? event.detail : null;
    const count = detail && typeof detail === 'object' ? detail.count : undefined;
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
      setThreatCount(count);
    }
  });

  initThreatCount();
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  initLanding();
}
