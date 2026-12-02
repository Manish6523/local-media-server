// Helpers shared by every page.
const UI = {
  /** Server data (titles, filenames, folder names...) must be escaped before it goes into innerHTML. */
  escape(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  },

  showKey(item) {
    return String(item.title || '').trim().toLowerCase();
  },

  /** All episodes belonging to the same series, in viewing order. */
  episodesOf(show, library) {
    const key = UI.showKey(show);
    return library
      .filter(m => m.type === 'show' && UI.showKey(m) === key)
      .sort((a, b) => (a.season - b.season) || (a.episode_start - b.episode_start));
  },

  /**
   * One entry per movie and one per series. Season and episode counts (and the favorite flag)
   * come from `library`, which defaults to the list itself.
   */
  groupTitles(list, library = list) {
    const seen = new Set();
    const out = [];
    list.forEach(item => {
      if (item.type !== 'show') {
        out.push(item);
        return;
      }
      const key = UI.showKey(item);
      if (seen.has(key)) return;
      seen.add(key);
      const found = UI.episodesOf(item, library);
      const episodes = found.length ? found : [item];
      out.push(Object.assign({}, item, {
        _seasons: new Set(episodes.map(e => e.season || 1)),
        _epCount: episodes.length,
        is_favorite: item.is_favorite || episodes.some(e => e.is_favorite) ? 1 : 0
      }));
    });
    return out;
  },

  /** Favorites are stored per file, so a series is (un)liked by updating each of its episodes. */
  async setFavorite(item, library, isFavorite) {
    const targets = item.type === 'show' ? UI.episodesOf(item, library) : [];
    if (!targets.length) targets.push(item);
    await Promise.all(targets.map(t => window.API.toggleFavorite(t.id, isFavorite)));
    targets.concat(item).forEach(t => { t.is_favorite = isFavorite ? 1 : 0; });
  },

  ratingNumber(item) {
    const raw = item.rating ? String(item.rating).split('/')[0].trim() : '';
    return raw && !isNaN(parseFloat(raw)) ? parseFloat(raw).toFixed(1) : '';
  },

  showSummary(item) {
    const seasons = item._seasons ? item._seasons.size : 1;
    const episodes = item._epCount || 1;
    return { seasons, episodes };
  },

  image(path) {
    return UI.escape(path ? window.API.resolveUrl(path) : '');
  },

  /** Characters of pairing and party codes: no 0/O, 1/I, so they can be read off a screen. */
  CODE_ALPHABET: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',

  /**
   * Six focusable cells for a code entered with the remote: Up/Down cycle the alphabet, number keys 2-9 (and
   * letter keys) fill a cell and move on, Left/Right move between cells, Enter calls `onEnter`. Keys are taken
   * on `document` before nav.js (on window) sees them, so focus stays on the cell being edited.
   * Returns `{ cells, value(), clear(), focus() }`.
   */
  codeCells(container, onEnter) {
    const alphabet = UI.CODE_ALPHABET;
    const cells = [];
    container.innerHTML = '';
    for (let i = 0; i < 6; i++) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'code-cell focusable w-16 h-20 rounded-2xl bg-black/35 border border-white/15 font-mono text-4xl font-bold text-white flex items-center justify-center';
      cell.setAttribute('data-code-cell', String(i));
      cells.push(cell);
      container.appendChild(cell);
    }
    const set = (cell, ch) => {
      cell.setAttribute('data-value', ch);
      cell.textContent = ch || '–';
    };
    cells.forEach(cell => set(cell, ''));
    const focusCell = (i) => {
      if (!window.nav) return;
      window.nav.scan();
      window.nav.focusElement(cells[Math.max(0, Math.min(cells.length - 1, i))]);
    };
    const fill = (at, ch) => {
      set(cells[at], ch);
      if (at < cells.length - 1) focusCell(at + 1);
    };
    document.addEventListener('keydown', (e) => {
      const at = cells.indexOf(document.querySelector('.focusable.focused'));
      if (at === -1) return;
      const k = e.keyCode;
      const cell = cells[at];
      const shown = cell.getAttribute('data-value') || '';
      const now = shown ? alphabet.indexOf(shown) : -1;
      let ch = '';
      if (k >= 50 && k <= 57) ch = String(k - 48);
      else if (k >= 98 && k <= 105) ch = String(k - 96);
      else if (k >= 65 && k <= 90) ch = String.fromCharCode(k);
      if (k === 38 || k === 40) {
        const step = k === 38 ? 1 : -1;
        set(cell, alphabet[now === -1 ? (step === 1 ? 0 : alphabet.length - 1) : (now + step + alphabet.length) % alphabet.length]);
      } else if (ch && alphabet.indexOf(ch) !== -1) {
        fill(at, ch);
      } else if (k === 37 && at > 0) {
        focusCell(at - 1);
      } else if (k === 39 && at < cells.length - 1) {
        focusCell(at + 1);
      } else if (k === 13) {
        if (onEnter) onEnter();
      } else if (k === 8) {
        set(cell, '');
        if (at > 0) focusCell(at - 1);
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    });
    return {
      cells,
      value: () => cells.map(c => c.getAttribute('data-value') || '').join(''),
      clear: () => cells.forEach(c => set(c, '')),
      focus: () => {
        const empty = cells.findIndex(c => !c.getAttribute('data-value'));
        focusCell(empty === -1 ? 0 : empty);
      }
    };
  },

  /** Full-screen "cannot reach the server" notice with a focusable Retry. */
  showLoadError(error) {
    console.error('Could not load from the server:', error);
    if (document.getElementById('load-error')) return;
    const box = document.createElement('div');
    box.id = 'load-error';
    box.className = 'fixed inset-0 z-30 flex flex-col items-center justify-center gap-5 px-24 text-center bg-black/85';
    box.innerHTML = `
      <h2 class="font-display text-3xl font-bold text-white">Can't reach the VidLock server</h2>
      <p class="text-sm text-white/70">Check that it is running at ${UI.escape(window.API.hostLabel())}.</p>
      <div class="flex items-center gap-4">
        <button class="focusable px-7 py-3 rounded-full bg-white text-black text-sm font-bold">Retry</button>
        <a href="settings.html" class="focusable px-7 py-3 rounded-full bg-white/15 text-white text-sm font-bold">Server Settings</a>
      </div>
    `;
    const retry = box.querySelector('button');
    retry.onclick = () => window.location.reload();
    document.body.appendChild(box);
    if (window.nav) {
      window.nav.scan();
      window.nav.focusElement(retry);
    }
  }
};

/** Cross-fading backdrop and title strip used by the grid pages. */
class Spotlight {
  constructor() {
    this.activeSlot = 'a';
    this.currentSrc = '';
    this.timer = null;
  }

  /** Follows remote focus across cards. `findItem` maps a card's data-item-id to its title. */
  follow(findItem) {
    window.nav.onFocusChange(target => {
      if (!target.dataset.itemId) return;
      const item = findItem(target.dataset.itemId);
      if (item) this.show(item);
    });
  }

  show(item) {
    const title = document.getElementById('spotlight-title');
    const meta = document.getElementById('spotlight-meta');
    if (title) title.innerText = item.title;
    if (meta) {
      const parts = [];
      if (item.year) parts.push(item.year);
      if (item.genres) parts.push(item.genres.split(',').slice(0, 2).map(s => s.trim()).join(' · '));
      meta.innerText = parts.join('  ·  ');
    }

    const path = item.backdrop || item.poster;
    const src = path ? window.API.resolveUrl(path) : '';
    if (!src || src === this.currentSrc) return;

    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.crossfade(src), 80);
  }

  crossfade(src) {
    const imgA = document.getElementById('catalog-bg-img-a');
    const imgB = document.getElementById('catalog-bg-img-b');
    if (!imgA || !imgB) return;

    const nextSlot = this.activeSlot === 'a' ? 'b' : 'a';
    const next = nextSlot === 'a' ? imgA : imgB;
    const previous = nextSlot === 'a' ? imgB : imgA;
    this.currentSrc = src;

    const reveal = () => {
      if (this.currentSrc !== src) return;
      this.activeSlot = nextSlot;
      next.style.zIndex = '2';
      previous.style.zIndex = '1';
      requestAnimationFrame(() => {
        next.classList.remove('opacity-0', 'scale-105');
        next.classList.add('opacity-90', 'scale-100');
        previous.classList.remove('opacity-90', 'scale-100');
        previous.classList.add('opacity-0', 'scale-105');
      });
    };

    // Reset the incoming image to hidden/scaled before loading the new source
    next.classList.remove('opacity-90', 'scale-100');
    next.classList.add('opacity-0', 'scale-105');
    next.onload = reveal;
    next.src = src;
    if (next.complete) reveal();
  }
}

window.UI = UI;
window.Spotlight = Spotlight;

// The server answers this app only once it is paired: every page but Settings (which holds the pairing screen)
// goes there while no token is stored, or when the server says it no longer knows this TV.
(function requirePairing() {
  const page = window.location.pathname.split('/').pop() || 'index.html';
  if (page === 'settings.html') return;
  if (!window.API.tvToken()) {
    window.API.pairingLost();
    return;
  }
  window.API.pairStatus()
    .then(status => { if (status && status.paired === false) window.API.pairingLost(); })
    .catch(() => { /* unreachable or an older server: the page shows its own error */ });
})();
