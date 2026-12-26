/* global window, document */
// Draws a tier label over each augment card the game is offering, and marks the best one.
const root = document.getElementById('root');

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function render(offer) {
  root.textContent = '';
  if (!offer) return;
  if (offer.debugBackground) document.body.style.backgroundImage = `url("${offer.debugBackground}")`;

  for (const a of offer.items) {
    const r = { ...a.rect, y: a.rect.y - (offer.top || 0) }; // the window starts at `top`
    const label = el('div', `label ${a.best ? 'best' : ''} ${!a.tier ? 'weak' : ''}`);
    const tierCls = a.tier ? `t-${a.tier.toLowerCase().replace('+', 'plus')}` : 't-none';
    label.appendChild(el('span', `tier ${tierCls}`, a.tier || '?'));
    if (a.best) label.appendChild(el('span', 'pick', 'BEST PICK'));
    else if (!a.tier) label.appendChild(el('span', 'sub', 'no metasrc data'));
    else if (a.source === 'all champions') label.appendChild(el('span', 'sub', 'all champs'));
    // Centered on the name, a little above it so the name stays readable (and readable by OCR).
    label.style.left = `${r.x + r.w / 2}px`;
    label.style.top = `${r.y - Math.max(10, r.h * 0.6)}px`;
    root.appendChild(label);

    if (a.best) {
      const pad = Math.max(6, r.h * 0.35);
      const ring = el('div', 'ring');
      ring.style.left = `${r.x - pad}px`;
      ring.style.top = `${r.y - pad}px`;
      ring.style.width = `${r.w + pad * 2}px`;
      ring.style.height = `${r.h + pad * 2}px`;
      root.appendChild(ring);
    }
  }
}

window.mayhem.on('offer', render);
