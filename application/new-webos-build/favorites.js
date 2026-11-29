// VidLock Apple TV+ Favorites View Controller
class FavoritesView {
  constructor() {
    this.items = [];
    this.activeType = 'all'; // 'all' | 'movie' | 'show'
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

    document.querySelectorAll('.fav-pill').forEach(pill => {
      pill.onclick = () => {
        this.activeType = pill.dataset.type || 'all';
        document.querySelectorAll('.fav-pill').forEach(p => {
          p.className = 'fav-pill focusable px-4 py-2 rounded-full text-xs font-semibold apple-glass text-white/85 hover:text-white';
        });
        pill.className = 'fav-pill focusable px-4 py-2 rounded-full text-xs font-semibold bg-white text-black shadow-md';
        this.renderGrid();
        window.nav.scan();
        const idx = window.nav.elements.indexOf(pill);
        if (idx !== -1) window.nav.focus(idx);
      };
    });

    try {
      const raw = await window.API.get(`/api/favorites?t=${Date.now()}`);
      this.items = this.dedupeShows(Array.isArray(raw) ? raw : []);
      this.renderGrid();
      this.setupSpotlightListener();
      if (this.items.length > 0) this.updateSpotlight(this.items[0]);
    } catch (err) {
      console.error('Favorites init failed:', err);
      const sub = document.getElementById('fav-subtitle');
      if (sub) sub.innerText = 'Could not load favorites';
    }

    window.nav.scan();
    const firstCard = document.querySelector('.media-card');
    if (firstCard) {
      const idx = window.nav.elements.indexOf(firstCard);
      if (idx !== -1) window.nav.focus(idx);
    }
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

  renderGrid() {
    const grid = document.getElementById('fav-grid');
    const sub = document.getElementById('fav-subtitle');
    if (!grid) return;
    grid.innerHTML = '';

    const filtered = this.activeType === 'all'
      ? this.items
      : this.items.filter(item => item.type === this.activeType);

    if (sub) {
      sub.innerText = `${filtered.length} ${filtered.length === 1 ? 'favorite' : 'favorites'}`;
    }

    if (filtered.length === 0) {
      grid.innerHTML = `
        <div class="col-span-full py-20 flex flex-col items-center justify-center gap-4 text-center">
          <div class="w-14 h-14 rounded-full apple-glass flex items-center justify-center text-white/60">
            <i data-lucide="heart" class="w-6 h-6"></i>
          </div>
          <div class="text-sm font-medium text-white/65">No favorite titles yet.</div>
          <a href="movies.html" class="focusable px-5 py-2.5 rounded-full bg-white text-black text-xs font-bold shadow">Browse Movies</a>
        </div>
      `;
      if (window.lucide) lucide.createIcons();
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
          <div class="absolute top-2.5 left-2.5 w-6 h-6 rounded-full bg-black/50 backdrop-blur-md flex items-center justify-center text-rose-400">
            <i data-lucide="heart" class="w-3.5 h-3.5 fill-current"></i>
          </div>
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

    if (window.lucide) lucide.createIcons();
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

      nextImg.classList.remove('opacity-90', 'scale-100');
      nextImg.classList.add('opacity-0', 'scale-105');
      nextImg.onload = reveal;
      nextImg.src = src;
      if (nextImg.complete) reveal();
    }, 80);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.favoritesApp = new FavoritesView();
});
