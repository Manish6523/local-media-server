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
