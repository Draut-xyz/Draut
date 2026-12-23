/**
 * Draut landing page scroll engine & live copycat link anatomy.
 *
 * Rules:
 * - Single IntersectionObserver for .reveal, .reveal-stagger children, and .stats-grid count-up.
 * - Single requestAnimationFrame loop for the 2px --gold top progress bar (never a scroll listener).
 * - Animates only transform and opacity. Never hijacks the wheel.
 * - Respects prefers-reduced-motion: shows everything immediately, no progress motion, no count-up.
 * - Uses real classifyLink() output from ./decode.js for the copycat link anatomy section.
 */

import { classifyLink } from './decode.js';

export const COPYCAT_SAMPLE_URL = 'https://xn--rbinhood-nbh.example';

const NUMBER_FORMAT = new Intl.NumberFormat('en-US');
const COUNT_DURATION_MS = 720;

function prefersReducedMotion() {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Pure helper to compute scroll progress ratio clamped to [0, 1].
 * @param {number} scrollY
 * @param {number} scrollHeight
 * @param {number} innerHeight
 * @returns {number}
 */
export function computeScrollProgress(scrollY, scrollHeight, innerHeight) {
  const scrollable = Math.max(0, scrollHeight - innerHeight);
  if (scrollable === 0) return 0;
  const raw = scrollY / scrollable;
  if (raw <= 0) return 0;
  if (raw >= 1) return 1;
  return raw;
}

/**
 * Pure helper to parse a displayed non-negative integer stat (e.g. "4,663" -> 4663).
 * Returns null for placeholders like "—" or empty strings.
 * @param {string | null | undefined} text
 * @returns {number | null}
 */
export function parseStatInteger(text) {
  const cleaned = String(text ?? '').replace(/,/g, '').trim();
  if (!/^\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Populate the three steps of "How a copycat link works" from real classifyLink output.
 */
function populateCopycatAnatomy() {
  const container = document.querySelector('[data-copycat-anatomy]');
  if (!container) return null;

  const result = classifyLink(COPYCAT_SAMPLE_URL);

  const hostSlot = container.querySelector('[data-cc-host]');
  const punySlot = container.querySelector('[data-cc-punycode]');
  const decodedSlot = container.querySelector('[data-cc-decoded]');
  const scriptSlot = container.querySelector('[data-cc-mixed]');
  const noteSlot = container.querySelector('[data-cc-note]');
  const codepointSlot = container.querySelector('[data-cc-codepoints]');

  if (hostSlot) hostSlot.textContent = result.host;
  if (punySlot) {
    punySlot.textContent = result.punycode ? 'Punycode detected (xn-- prefix)' : 'Plain ASCII';
  }
  if (decodedSlot) decodedSlot.textContent = result.decoded;
  if (scriptSlot) {
    scriptSlot.textContent = result.mixedScript
      ? 'Mixed script flagged'
      : 'Single script';
  }
  if (noteSlot) noteSlot.textContent = result.note;

  if (codepointSlot) {
    const nonAscii = [];
    for (const ch of result.decoded) {
      const cp = ch.codePointAt(0);
      if (typeof cp === 'number' && cp > 127) {
        const hex = cp.toString(16).toUpperCase().padStart(4, '0');
        nonAscii.push(`"${ch}" is U+${hex} (not Latin)`);
      }
    }
    codepointSlot.textContent =
      nonAscii.length > 0
        ? `Hidden character: ${nonAscii.join(', ')}.`
        : 'All characters are standard ASCII.';
  }

  return result;
}

/**
 * Run a single ease-out cubic count-up from 0 to `target` on an element.
 * @param {Element} el
 * @param {number} target
 */
function animateCount(el, target) {
  if (target === 0 || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
    el.textContent = NUMBER_FORMAT.format(target);
    return;
  }

  const start = performance.now();
  el.textContent = '0';

  function step(now) {
    const progress = Math.min(1, (now - start) / COUNT_DURATION_MS);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = Math.round(target * eased);
    el.textContent = NUMBER_FORMAT.format(current);
    if (progress < 1) {
      requestAnimationFrame(step);
    }
  }

  requestAnimationFrame(step);
}

/**
 * Run the stats count-up once when the stats row enters view, using only real numbers.
 * Never hard-codes a threat count.
 * @param {Element} grid
 */
function triggerStatsCountUp(grid) {
  if (grid.getAttribute('data-counted') === 'true') return;
  grid.setAttribute('data-counted', 'true');

  const items = grid.querySelectorAll('.stat-value');
  for (const el of items) {
    // Live [data-threat-count] is animated directly by js/landing.js when the real count arrives.
    if (el.hasAttribute('data-threat-count')) continue;
    const parsed = parseStatInteger(el.textContent);
    if (parsed !== null) {
      animateCount(el, parsed);
    }
  }
}

/**
 * Create and drive the 2px --gold scroll progress bar inside one rAF loop.
 * Never registers a scroll event listener.
 */
function initProgressBar() {
  const bar = document.createElement('div');
  bar.className = 'scroll-progress';
  bar.setAttribute('aria-hidden', 'true');
  document.body.appendChild(bar);

  if (prefersReducedMotion()) {
    bar.style.transform = 'scaleX(0)';
    return () => {};
  }

  let rafId = 0;
  let lastProgress = -1;

  function tick() {
    const root = document.documentElement;
    const progress = computeScrollProgress(
      window.scrollY || window.pageYOffset || 0,
      root.scrollHeight,
      window.innerHeight
    );

    if (Math.abs(progress - lastProgress) > 0.0005) {
      lastProgress = progress;
      bar.style.transform = `scaleX(${progress.toFixed(4)})`;
    }

    rafId = requestAnimationFrame(tick);
  }

  rafId = requestAnimationFrame(tick);

  return () => {
    if (rafId) cancelAnimationFrame(rafId);
  };
}

function initScroll() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  populateCopycatAnatomy();

  const revealTargets = Array.from(document.querySelectorAll('.reveal'));
  const staggerContainers = Array.from(document.querySelectorAll('.reveal-stagger'));
  const staggerChildren = [];
  for (const container of staggerContainers) {
    const kids = Array.from(container.children);
    kids.forEach((child, index) => {
      child.classList.add('reveal-stagger-item');
      child.style.transitionDelay = `${index * 70}ms`;
      staggerChildren.push(child);
    });
  }

  const statsGrid = document.querySelector('.stats-grid');
  const reduced = prefersReducedMotion();

  if (reduced || typeof IntersectionObserver !== 'function') {
    for (const el of revealTargets) el.classList.add('is-revealed');
    for (const el of staggerChildren) el.classList.add('is-revealed');
    if (statsGrid) statsGrid.setAttribute('data-counted', 'true');
    initProgressBar();
    return;
  }

  // Single IntersectionObserver for all reveals, staggered items, and the stats row count-up.
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const target = entry.target;

        if (target.classList.contains('stats-grid')) {
          triggerStatsCountUp(target);
        } else {
          target.classList.add('is-revealed');
        }

        observer.unobserve(target);
      }
    },
    {
      threshold: 0.12,
      rootMargin: '0px 0px -4% 0px',
    }
  );

  for (const el of revealTargets) {
    observer.observe(el);
  }
  for (const el of staggerChildren) {
    observer.observe(el);
  }
  if (statsGrid) {
    observer.observe(statsGrid);
  }

  initProgressBar();
}

if (typeof document !== 'undefined') {
  initScroll();
}
