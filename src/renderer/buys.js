/* global window, document */
// Draws the plan from src/shopping.js. Only what changed is touched: gold moves every second.
const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString('en-US');
const put = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
let shownNext = '';

window.mayhem.on('buys', (p) => {
  const t = p.target;
  document.body.className = p.done ? 'done' : t.left <= p.gold ? 'ready' : '';
  put('gold', fmt(p.gold));
  put('name', p.done ? 'Build finished' : t.name);
  put('left', p.done ? '' : t.left <= p.gold ? `costs ${fmt(t.left)}` : `${fmt(t.left - p.gold)} to go`);
  if (t && t.icon && $('icon').getAttribute('src') !== t.icon) $('icon').src = t.icon;
  $('fill').style.width = t ? `${Math.min(100, Math.round(((t.total - t.left + p.gold) / Math.max(1, t.total)) * 100))}%` : '0';

  $('buy').textContent = '';
  if (!p.done && t.left > p.gold) {
    if (p.buy.length) {
      const b = document.createElement('b');
      b.textContent = p.buy.map((x) => `${x.name} ${fmt(x.cost)}`).join(' + ');
      $('buy').append('Parts in reach: ', b);
    } else $('buy').textContent = 'No part in reach yet';
  }

  const next = JSON.stringify(p.next);
  if (next === shownNext) return;
  shownNext = next;
  $('next').replaceChildren(...p.next.filter((n) => n.icon).map((n) => { const i = document.createElement('img'); i.src = n.icon; i.alt = n.name; return i; }));
});
