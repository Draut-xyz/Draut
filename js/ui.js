/**
 * Draut UI helpers — small DOM utilities and brand mark only.
 * No page logic lives here.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Query a single element inside root.
 * @param {string} selector
 * @param {ParentNode} [root=document]
 * @returns {Element | null}
 */
export function qs(selector, root = document) {
  return root.querySelector(selector);
}

/**
 * Query all matching elements inside root as a plain Array.
 * @param {string} selector
 * @param {ParentNode} [root=document]
 * @returns {Element[]}
 */
export function qsa(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

/**
 * Create a DOM element with attributes, event listeners, and children.
 * @param {string} tag
 * @param {Record<string, unknown>} [attrs={}]
 * @param {Array<Node | string | number | null | undefined | false>} [children=[]]
 * @returns {HTMLElement}
 */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);

  if (attrs && typeof attrs === 'object') {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;

      if (key === 'class' || key === 'className') {
        node.className = String(value);
      } else if (key === 'text') {
        node.textContent = String(value);
      } else if (key === 'dataset' && typeof value === 'object') {
        for (const [dataKey, dataVal] of Object.entries(value)) {
          if (dataVal !== null && dataVal !== undefined) {
            node.dataset[dataKey] = String(dataVal);
          }
        }
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }

  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }

  return node;
}

/**
 * Format an address as 0x1234...abcd.
 * Returns empty string for empty input, or the trimmed value if already short.
 * @param {string} address
 * @returns {string}
 */
export function short(address) {
  if (typeof address !== 'string') return '';
  const value = address.trim();
  if (value.length <= 10) return value;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

/**
 * Create a button that copies `text` to the clipboard and shows brief confirmation.
 * @param {string} text
 * @param {string} [label='Copy']
 * @returns {HTMLButtonElement}
 */
export function copyButton(text, label = 'Copy') {
  let resetTimer = null;

  const button = el('button', {
    type: 'button',
    class: 'copy-btn',
    'aria-label': `Copy ${label.toLowerCase()}`,
    text: label,
  });

  button.addEventListener('click', async () => {
    const value = String(text ?? '');
    let copied = false;

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(value);
        copied = true;
      } catch {
        copied = false;
      }
    }

    if (!copied) {
      const textarea = el('textarea', {
        'aria-hidden': 'true',
        tabindex: '-1',
      });
      textarea.value = value;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      textarea.remove();
    }

    if (resetTimer) clearTimeout(resetTimer);

    if (copied) {
      button.textContent = 'Copied';
      button.setAttribute('aria-label', `${label} copied`);
    } else {
      button.textContent = 'Failed';
      toast('Could not copy automatically. Please select and copy manually.');
    }

    resetTimer = setTimeout(() => {
      button.textContent = label;
      button.setAttribute('aria-label', `Copy ${label.toLowerCase()}`);
      resetTimer = null;
    }, 1800);
  });

  return /** @type {HTMLButtonElement} */ (button);
}

/**
 * Show a calm, temporary status toast.
 * @param {string} message
 * @param {number} [duration=3600]
 * @returns {HTMLElement}
 */
export function toast(message, duration = 3600) {
  let region = qs('#toast-region');
  if (!region) {
    region = el('div', {
      id: 'toast-region',
      class: 'toast-region',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    });
    document.body.appendChild(region);
  }

  const item = el('div', { class: 'toast', text: String(message ?? '') });
  region.appendChild(item);

  requestAnimationFrame(() => {
    item.classList.add('is-visible');
  });

  const hideAfter = Math.max(1200, Number(duration) || 3600);
  setTimeout(() => {
    item.classList.remove('is-visible');
    setTimeout(() => {
      item.remove();
    }, 180);
  }, hideAfter);

  return item;
}

/**
 * Build an SVG element with attributes.
 * @param {string} tag
 * @param {Record<string, string | number>} attrs
 * @returns {SVGElement}
 */
function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

let logoInstanceSeq = 0;

/**
 * Return the Draut logo mark as an inline SVG element matching the brand emblem:
 * a pointed-oval shield of four sculpted petals (split top cap in --ink/--stone,
 * right crescent in --stone, split bottom cap in --olive/--ink, left crescent in --ink)
 * separated by clean diagonal channels around a --card rounded diamond holding a --gold diamond.
 * Strictly uses the declared CSS colour tokens and loads no image files.
 * @param {number} [size=22]
 * @returns {SVGSVGElement}
 */
export function logoMark(size = 22) {
  const px = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 22;
  const uid = `draut-logo-${++logoInstanceSeq}`;
  const clipId = `${uid}-clip`;
  const maskId = `${uid}-mask`;

  const svg = /** @type {SVGSVGElement} */ (
    svgEl('svg', {
      class: 'logo-mark',
      width: px,
      height: px,
      viewBox: '0 0 64 64',
      fill: 'none',
      xmlns: SVG_NS,
      'aria-hidden': 'true',
      focusable: 'false',
    })
  );

  // Outer shield: C1-continuous tangent lines from top/bottom peaks to side arcs.
  const shieldPath =
    'M 32 3 L 45.0 11.0 A 24.7 24.7 0 0 1 45.0 53.0 L 32 61 L 19.0 53.0 A 24.7 24.7 0 0 1 19.0 11.0 Z';

  const defs = svgEl('defs');

  const clip = svgEl('clipPath', { id: clipId });
  clip.appendChild(svgEl('path', { d: shieldPath }));
  defs.appendChild(clip);

  // Transparent diagonal ribbon channels + rounded centre cutout via mask
  // so gaps stay clean over both --paper and --card backgrounds.
  const mask = svgEl('mask', { id: maskId });
  mask.appendChild(svgEl('rect', { x: 0, y: 0, width: 64, height: 64, fill: 'white' }));

  // NW channel: straight along top-left wedge, smoothly curving scoop at left petal.
  mask.appendChild(
    svgEl('path', {
      d: 'M 26.8 30.2 L 15.2 18.6 C 12.2 15.6 10.8 13.0 10.8 10.2 L 16.0 9.6 C 17.0 12.8 19.0 16.0 21.8 18.8 L 30.2 27.2 Z',
      fill: 'black',
    })
  );
  // SE channel mirroring NW (180deg rotation around 32,32).
  mask.appendChild(
    svgEl('path', {
      d: 'M 37.2 33.8 L 48.8 45.4 C 51.8 48.4 53.2 51.0 53.2 53.8 L 48.0 54.4 C 47.0 51.2 45.0 48.0 42.2 45.2 L 33.8 36.8 Z',
      fill: 'black',
    })
  );
  // NE channel: straight diagonal along right petal, rounded shoulder on top-right wedge.
  mask.appendChild(
    svgEl('path', {
      d: 'M 33.6 26.8 L 44.8 15.6 C 46.8 13.6 48.4 11.4 49.4 9.0 L 53.8 13.4 L 37.2 30.0 Z',
      fill: 'black',
    })
  );
  // SW channel mirroring NE (180deg rotation around 32,32).
  mask.appendChild(
    svgEl('path', {
      d: 'M 30.4 37.2 L 19.2 48.4 C 17.2 50.4 15.6 52.6 14.6 55.0 L 10.2 50.6 L 26.8 34.0 Z',
      fill: 'black',
    })
  );

  // Rounded diamond cutout at centre separating all four petals cleanly.
  mask.appendChild(
    svgEl('rect', {
      x: 22.8,
      y: 22.8,
      width: 18.4,
      height: 18.4,
      rx: 3.4,
      fill: 'black',
      transform: 'rotate(45 32 32)',
    })
  );
  defs.appendChild(mask);
  svg.appendChild(defs);

  // Petal colour zones clipped to the outer shield and carved by the mask.
  const body = svgEl('g', {
    'clip-path': `url(#${clipId})`,
    mask: `url(#${maskId})`,
  });

  // Top petal — left half (--ink)
  body.appendChild(svgEl('polygon', { points: '32,0 32,32 0,0', fill: 'var(--ink)' }));
  // Top petal — right half (--stone)
  body.appendChild(svgEl('polygon', { points: '32,0 64,0 32,32', fill: 'var(--stone)' }));
  // Right petal (--stone)
  body.appendChild(svgEl('polygon', { points: '64,0 64,64 32,32', fill: 'var(--stone)' }));
  // Bottom petal — right half (--ink)
  body.appendChild(svgEl('polygon', { points: '32,32 64,64 32,64', fill: 'var(--ink)' }));
  // Bottom petal — left half (--olive)
  body.appendChild(svgEl('polygon', { points: '32,32 32,64 0,64', fill: 'var(--olive)' }));
  // Left petal (--ink)
  body.appendChild(svgEl('polygon', { points: '0,0 32,32 0,64', fill: 'var(--ink)' }));

  svg.appendChild(body);

  // Rounded cream (--card) centre square framing the inner --gold diamond.
  svg.appendChild(
    svgEl('rect', {
      x: 23.8,
      y: 23.8,
      width: 16.4,
      height: 16.4,
      rx: 2.8,
      fill: 'var(--card)',
      transform: 'rotate(45 32 32)',
    })
  );

  // Inner --gold diamond with generous cream border around all four sides.
  svg.appendChild(
    svgEl('polygon', {
      points: '32,25.2 38.8,32 32,38.8 25.2,32',
      fill: 'var(--gold)',
    })
  );

  return svg;
}
