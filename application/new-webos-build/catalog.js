// Shared Apple TV+ Catalog View Controller for Movies & TV Series
class CatalogView {
  constructor(mediaType) {
    this.mediaType = mediaType; // 'movie' | 'show'
    this.items = [];
    this.activeGenre = 'All';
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

    try {
      const feed = await window.API.getHomeFeed();
      const raw = (feed.media || []).filter(m => m.type === this.mediaType);

      if (this.mediaType === 'show') {
        // Group episodes by series title, keeping season & episode counts
        const showMap = new Map();
        raw.forEach(ep => {
          const key = ep.title.trim().toLowerCase();
          if (!showMap.has(key)) {
            showMap.set(key, {
              ...ep,
              _seasons: new Set([ep.season || 1]),
              _epCount: 1
            });
          } else {
            const entry = showMap.get(key);
            entry._seasons.add(ep.season || 1);
            entry._epCount += 1;
          }
        });
        this.items = Array.from(showMap.values());
      } else {
        this.items = raw;
      }

      // Sort alphabetically or by rating/year if desired — keep library order or title
      this.updateSubtitle(this.items.length);
      this.renderGenreFilters();
      this.renderGrid();
      this.setupSpotlightListener();

      if (this.items.length > 0) {
        this.updateSpotlight(this.items[0]);
      }

      window.nav.scan();
      const firstCard = document.querySelector('.media-card');
      if (firstCard) {
        const idx = window.nav.elements.indexOf(firstCard);
        if (idx !== -1) window.nav.focus(idx);
      }
    } catch (err) {
      console.error('Catalog init failed:', err);
    }
  }

  updateSubtitle(count) {
    const sub = document.getElementById('catalog-subtitle');
    if (!sub) return;
    sub.innerText = this.mediaType === 'show'
      ? `${count} ${count === 1 ? 'series' : 'series'} in your library`
      : `${count} ${count === 1 ? 'movie' : 'movies'} in your library`;
  }

  renderGenreFilters() {
    const container = document.getElementById('genre-filters');
    if (!container) return;

    const genreCounts = new Map();
    this.items.forEach(item => {
      if (!item.genres) return;
      item.genres.split(',').forEach(g => {
        const clean = g.trim();
        if (clean) genreCounts.set(clean, (genreCounts.get(clean) || 0) + 1);
      });
    });

    const topGenres = ['All', ...Array.from(genreCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 7)
      .map(e => e[0])];

    container.innerHTML = '';
    topGenres.forEach(genre => {
      const btn = document.createElement('button');
      const isActive = genre === this.activeGenre;
      btn.className = `genre-pill focusable px-4 py-2 rounded-full text-xs font-semibold shrink-0 transition-all ${
        isActive ? 'bg-white text-black shadow-md' : 'apple-glass text-white/85 hover:text-white'
      }`;
      btn.innerText = genre;
      btn.onclick = () => {
        this.activeGenre = genre;
        container.querySelectorAll('.genre-pill').forEach(p => {
          p.className = 'genre-pill focusable px-4 py-2 rounded-full text-xs font-semibold shrink-0 transition-all apple-glass text-white/85 hover:text-white';
        });
        btn.className = 'genre-pill focusable px-4 py-2 rounded-full text-xs font-semibold shrink-0 transition-all bg-white text-black shadow-md';
        this.renderGrid();
        window.nav.scan();
        const idx = window.nav.elements.indexOf(btn);
        if (idx !== -1) window.nav.focus(idx);
      };
      container.appendChild(btn);
    });
  }

  renderGrid() {
    const grid = document.getElementById('catalog-grid');
    if (!grid) return;
    grid.innerHTML = '';

    const filtered = this.activeGenre === 'All'
      ? this.items
      : this.items.filter(item =>
          (item.genres || '').toLowerCase().split(',').map(s => s.trim()).includes(this.activeGenre.toLowerCase())
        );

    this.updateSubtitle(filtered.length);

    filtered.forEach(item => {
      const card = document.createElement('a');
      card.href = `detail.html?id=${item.id}`;
      card.dataset.itemId = item.id;

      const isShow = this.mediaType === 'show';
      card.className = `media-card focusable group relative rounded-2xl apple-card overflow-hidden ${
        isShow ? 'aspect-[16/9]' : 'aspect-[2/3]'
      }`;

      const imgPath = isShow ? (item.backdrop || item.poster) : (item.poster || item.backdrop);
      const imgSrc = imgPath ? window.API.resolveUrl(imgPath) : '';
      const rawRating = item.rating ? String(item.rating).split('/')[0].trim() : '';
      const ratingNum = rawRating && !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : '';

      let subText = item.year || 'Movie';
      if (isShow) {
        const sCount = item._seasons ? item._seasons.size : (item.season || 1);
        const eCount = item._epCount || 1;
        subText = `${sCount} ${sCount === 1 ? 'Season' : 'Seasons'} · ${eCount} Ep${eCount === 1 ? '' : 's'}`;
      }

      card.innerHTML = `
        <div class="w-full h-full relative overflow-hidden">
          <img src="${imgSrc}" alt="${item.title}" loading="lazy" class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
          <div class="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent"></div>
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
      if (target && target.dataset && target.dataset.itemId) {
        const found = this.items.find(i => String(i.id) === String(target.dataset.itemId));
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

      // Reset nextImg to hidden/scaled before loading new src
      nextImg.classList.remove('opacity-90', 'scale-100');
      nextImg.classList.add('opacity-0', 'scale-105');
      nextImg.onload = reveal;
      nextImg.src = src;
      if (nextImg.complete) reveal();
    }, 80);
  }
}

window.CatalogView = CatalogView;
