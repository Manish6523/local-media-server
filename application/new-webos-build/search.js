// VidLock Apple TV+ Search View Controller
class SearchView {
  constructor() {
    this.allItems = [];
    this.results = [];
    this.activeType = 'all'; // 'all' | 'movie' | 'show'
    this.query = '';
    this.debounceTimer = null;
    this.spotlight = new window.Spotlight();
    this.init();
  }

  async init() {
    if (window.lucide) lucide.createIcons();

    const input = document.getElementById('search-input');
    const clearBtn = document.getElementById('search-clear');

    if (input) {
      input.addEventListener('input', () => {
        this.query = input.value.trim();
        if (clearBtn) clearBtn.classList.toggle('hidden', this.query.length === 0);
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => this.runSearch(), 220);
      });
    }

    if (clearBtn) {
      clearBtn.onclick = () => {
        if (input) {
          input.value = '';
          this.query = '';
        }
        clearBtn.classList.add('hidden');
        this.runSearch();
        window.nav.scan();
        if (input) {
          const idx = window.nav.elements.indexOf(input);
          if (idx !== -1) window.nav.focus(idx);
        }
      };
    }

    document.querySelectorAll('.type-pill').forEach(pill => {
      pill.onclick = () => {
        this.activeType = pill.dataset.type || 'all';
        document.querySelectorAll('.type-pill').forEach(p => {
          p.className = 'type-pill focusable px-5 py-2 rounded-full text-xs font-semibold text-white/80 hover:text-white';
        });
        pill.className = 'type-pill focusable px-5 py-2 rounded-full text-xs font-bold bg-white text-black shadow';
        this.renderGrid();
        window.nav.scan();
        const idx = window.nav.elements.indexOf(pill);
        if (idx !== -1) window.nav.focus(idx);
      };
    });

    try {
      this.allItems = window.UI.groupTitles(await window.API.getMedia());
      this.renderQuickChips();
      this.runSearch();
      this.spotlight.follow(id => this.results.find(i => String(i.id) === String(id)));
      this.keepSearchBarVisible();
      if (this.results.length > 0) this.spotlight.show(this.results[0]);
    } catch (err) {
      window.UI.showLoadError(err);
      return;
    }

    window.nav.scan();
    if (window.nav.focusElement(input)) window.scrollTo({ top: 0, behavior: 'auto' });
  }

  renderQuickChips() {
    const container = document.getElementById('quick-chips');
    if (!container) return;

    const genreCounts = new Map();
    this.allItems.forEach(item => {
      if (!item.genres) return;
      item.genres.split(',').forEach(g => {
        const clean = g.trim();
        if (clean) genreCounts.set(clean, (genreCounts.get(clean) || 0) + 1);
      });
    });

    const topGenres = Array.from(genreCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(e => e[0]);

    container.innerHTML = '';
    topGenres.forEach(genre => {
      const btn = document.createElement('button');
      const isActive = this.query.toLowerCase() === genre.toLowerCase();
      btn.className = `quick-chip focusable px-3.5 py-1.5 rounded-full text-[11px] font-semibold shrink-0 transition-all ${
        isActive ? 'bg-white text-black shadow' : 'apple-glass text-white/80 hover:text-white'
      }`;
      btn.innerText = genre;
      btn.onclick = () => {
        const input = document.getElementById('search-input');
        const clearBtn = document.getElementById('search-clear');
        const nextVal = isActive ? '' : genre;
        if (input) input.value = nextVal;
        this.query = nextVal;
        if (clearBtn) clearBtn.classList.toggle('hidden', !nextVal);
        this.renderQuickChips();
        this.runSearch();
      };
      container.appendChild(btn);
    });
  }

  /** The server's search only matches titles, so match titles and genres against the loaded library. */
  runSearch() {
    const q = this.query.toLowerCase();
    this.results = q
      ? this.allItems.filter(m => `${m.title || ''}\n${m.genres || ''}`.toLowerCase().indexOf(q) !== -1)
      : this.allItems.slice(0, 24);
    this.renderGrid();
    window.nav.scan();
  }

  renderGrid() {
    const grid = document.getElementById('search-grid');
    const sub = document.getElementById('search-subtitle');
    if (!grid) return;
    grid.innerHTML = '';

    const filtered = this.activeType === 'all'
      ? this.results
      : this.results.filter(item => item.type === this.activeType);

    if (sub) {
      sub.innerText = this.query
        ? `${filtered.length} ${filtered.length === 1 ? 'result' : 'results'} for "${this.query}"`
        : `Showing ${filtered.length} titles from your library`;
    }

    if (filtered.length === 0) {
      grid.innerHTML = `
        <div class="col-span-full py-16 text-center text-white/55 text-sm font-medium">
          No matching titles found${this.query ? ` for "${window.UI.escape(this.query)}"` : ''}.
        </div>
      `;
      return;
    }

    filtered.forEach(item => {
      const card = document.createElement('a');
      card.href = `detail.html?id=${item.id}`;
      card.dataset.itemId = item.id;
      card.className = 'media-card focusable group relative rounded-2xl apple-card overflow-hidden aspect-[2/3]';

      const imgSrc = window.UI.image(item.poster || item.backdrop);
      const ratingNum = window.UI.ratingNumber(item);

      let subText = item.year || 'Movie';
      if (item.type === 'show') {
        const { seasons, episodes } = window.UI.showSummary(item);
        subText = `Series · ${seasons}S · ${episodes}E`;
      }

      card.innerHTML = `
        <div class="w-full h-full relative overflow-hidden">
          <img src="${imgSrc}" alt="${window.UI.escape(item.title)}" loading="lazy" class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
          <div class="absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent"></div>
          ${ratingNum ? `
            <div class="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/45 backdrop-blur-md text-[10px] font-semibold text-amber-300 flex items-center gap-1">
              <span>★</span><span>${ratingNum}</span>
            </div>
          ` : ''}
          <div class="absolute inset-x-0 bottom-0 p-3.5 flex flex-col gap-0.5">
            <span class="text-xs sm:text-sm font-semibold text-white truncate drop-shadow">${window.UI.escape(item.title)}</span>
            <span class="text-[11px] font-medium text-white/70 truncate drop-shadow">${window.UI.escape(subText)}</span>
          </div>
        </div>
      `;

      card.addEventListener('mouseenter', () => this.spotlight.show(item));
      grid.appendChild(card);
    });
  }

  keepSearchBarVisible() {
    window.nav.onFocusChange(target => {
      if (
        target.id === 'search-input' ||
        target.id === 'search-clear' ||
        target.classList.contains('type-pill') ||
        target.classList.contains('quick-chip')
      ) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.searchApp = new SearchView();
});
