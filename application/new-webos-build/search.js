// VidLock Apple TV+ Search View Controller
class SearchView {
  constructor() {
    this.allItems = [];
    this.results = [];
    this.activeType = 'all'; // 'all' | 'movie' | 'show'
    this.query = '';
    this.debounceTimer = null;
    this.activeBgSlot = 'a';
    this.currentBgSrc = '';
    this.bgTimer = null;
    this.init();
  }

  async init() {
    if (window.lucide) lucide.createIcons();

    const serverLabel = document.getElementById('label-server-ip');
    if (serverLabel && window.API) {
      serverLabel.innerText = window.API.serverUrl.replace(/^https?:\/\//, '');
    }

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
      const media = await window.API.get(`/api/media?t=${Date.now()}`);
      this.allItems = this.dedupeShows(Array.isArray(media) ? media : []);
      this.results = this.allItems.slice(0, 24);
      this.renderQuickChips();
      this.renderGrid();
      this.setupSpotlightListener();
      if (this.results.length > 0) this.updateSpotlight(this.results[0]);
    } catch (err) {
      console.error('Search init failed:', err);
    }

    window.nav.scan();
    if (input) {
      const idx = window.nav.elements.indexOf(input);
      if (idx !== -1) window.nav.focus(idx);
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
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

  dedupeShows(rawList) {
    const out = [];
    const showMap = new Map();
    rawList.forEach(item => {
      if (item.type === 'show') {
        const key = (item.title || '').trim().toLowerCase();
        if (!showMap.has(key)) {
          const grouped = {
            ...item,
            _seasons: new Set([item.season || 1]),
            _epCount: 1
          };
          showMap.set(key, grouped);
          out.push(grouped);
        } else {
          const entry = showMap.get(key);
          entry._seasons.add(item.season || 1);
          entry._epCount += 1;
        }
      } else {
        out.push(item);
      }
    });
    return out;
  }

  async runSearch() {
    const sub = document.getElementById('search-subtitle');
    if (!this.query) {
      this.results = this.allItems.slice(0, 24);
      if (sub) sub.innerText = 'Browse suggestions or type to search your library';
      this.renderGrid();
      window.nav.scan();
      return;
    }

    try {
      const data = await window.API.search(this.query);
      const raw = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : []);
      this.results = this.dedupeShows(raw);
    } catch {
      const q = this.query.toLowerCase();
      this.results = this.allItems.filter(m =>
        (m.title || '').toLowerCase().includes(q) ||
        (m.genres || '').toLowerCase().includes(q) ||
        (m.actors || '').toLowerCase().includes(q)
      );
    }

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
          No matching titles found${this.query ? ` for "${this.query}"` : ''}.
        </div>
      `;
      return;
    }

    filtered.forEach(item => {
      const card = document.createElement('a');
      card.href = `detail.html?id=${item.id}`;
      card.dataset.itemId = item.id;
      card.className = 'media-card focusable group relative rounded-2xl apple-card overflow-hidden aspect-[2/3]';

      const imgPath = item.poster || item.backdrop;
      const imgSrc = imgPath ? window.API.resolveUrl(imgPath) : '';
      const rawRating = item.rating ? String(item.rating).split('/')[0].trim() : '';
      const ratingNum = rawRating && !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : '';
      const isShow = item.type === 'show';

      let subText = item.year || 'Movie';
      if (isShow) {
        const sCount = item._seasons ? item._seasons.size : (item.season || 1);
        const eCount = item._epCount || 1;
        subText = `Series · ${sCount}S · ${eCount}E`;
      }

      card.innerHTML = `
        <div class="w-full h-full relative overflow-hidden">
          <img src="${imgSrc}" alt="${item.title}" loading="lazy" class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
          <div class="absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent"></div>
          ${ratingNum ? `
            <div class="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/45 backdrop-blur-md text-[10px] font-semibold text-amber-300 flex items-center gap-1">
              <span>★</span><span>${ratingNum}</span>
            </div>
          ` : ''}
          <div class="absolute inset-x-0 bottom-0 p-3.5 flex flex-col gap-0.5">
            <span class="text-xs sm:text-sm font-semibold text-white truncate drop-shadow">${item.title}</span>
            <span class="text-[11px] font-medium text-white/70 truncate drop-shadow">${subText}</span>
          </div>
        </div>
      `;

      card.addEventListener('mouseenter', () => this.updateSpotlight(item));
      grid.appendChild(card);
    });
  }

  setupSpotlightListener() {
    if (!window.nav || typeof window.nav.onFocusChange !== 'function') return;
    window.nav.onFocusChange((target) => {
      if (!target) return;
      if (
        target.id === 'search-input' ||
        target.id === 'search-clear' ||
        target.classList.contains('type-pill') ||
        target.classList.contains('quick-chip')
      ) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
      if (target.dataset && target.dataset.itemId) {
        const found = this.results.find(i => String(i.id) === String(target.dataset.itemId));
        if (found) this.updateSpotlight(found);
      }
    });
  }

  updateSpotlight(item) {
    const spotTitle = document.getElementById('spotlight-title');
    const spotMeta = document.getElementById('spotlight-meta');
    if (spotTitle) spotTitle.innerText = item.title;
    if (spotMeta) {
      const parts = [];
      if (item.year) parts.push(item.year);
      if (item.genres) parts.push(item.genres.split(',').slice(0, 2).map(s => s.trim()).join(' · '));
      spotMeta.innerText = parts.join('  ·  ');
    }

    const src = item.backdrop ? window.API.resolveUrl(item.backdrop) : (item.poster ? window.API.resolveUrl(item.poster) : '');
    if (!src || src === this.currentBgSrc) return;

    if (this.bgTimer) clearTimeout(this.bgTimer);
    this.bgTimer = setTimeout(() => {
      const imgA = document.getElementById('catalog-bg-img-a');
      const imgB = document.getElementById('catalog-bg-img-b');
      if (!imgA || !imgB) return;

      const nextSlot = this.activeBgSlot === 'a' ? 'b' : 'a';
      const nextImg = nextSlot === 'a' ? imgA : imgB;
      const curImg = nextSlot === 'a' ? imgB : imgA;

      this.currentBgSrc = src;

      const reveal = () => {
        if (this.currentBgSrc !== src) return;
        this.activeBgSlot = nextSlot;
        nextImg.style.zIndex = '2';
        curImg.style.zIndex = '1';

        requestAnimationFrame(() => {
          nextImg.classList.remove('opacity-0', 'scale-105');
          nextImg.classList.add('opacity-90', 'scale-100');
          curImg.classList.remove('opacity-90', 'scale-100');
          curImg.classList.add('opacity-0', 'scale-105');
        });
      };

      nextImg.classList.remove('opacity-90', 'scale-100');
      nextImg.classList.add('opacity-0', 'scale-105');
      nextImg.onload = reveal;
      nextImg.src = src;
      if (nextImg.complete) reveal();
    }, 80);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.searchApp = new SearchView();
});
