// Shared Apple TV+ Catalog View Controller for Movies & TV Series
class CatalogView {
  constructor(mediaType) {
    this.mediaType = mediaType; // 'movie' | 'show'
    this.items = [];
    this.activeGenre = 'All';
    this.spotlight = new window.Spotlight();
    this.init();
  }

  async init() {
    if (window.lucide) lucide.createIcons();

    try {
      const media = await window.API.getMedia();
      this.items = window.UI.groupTitles(media.filter(m => m.type === this.mediaType));

      this.updateSubtitle(this.items.length);
      this.renderGenreFilters();
      this.renderGrid();
      this.spotlight.follow(id => this.items.find(i => String(i.id) === String(id)));
      if (this.items.length > 0) this.spotlight.show(this.items[0]);

      window.nav.scan();
      window.nav.focusElement(document.querySelector('.media-card'));
    } catch (err) {
      window.UI.showLoadError(err);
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

      const imgSrc = window.UI.image(isShow ? (item.backdrop || item.poster) : (item.poster || item.backdrop));
      const ratingNum = window.UI.ratingNumber(item);

      let subText = item.year || 'Movie';
      if (isShow) {
        const { seasons, episodes } = window.UI.showSummary(item);
        subText = `${seasons} ${seasons === 1 ? 'Season' : 'Seasons'} · ${episodes} Ep${episodes === 1 ? '' : 's'}`;
      }

      card.innerHTML = `
        <div class="w-full h-full relative overflow-hidden">
          <img src="${imgSrc}" alt="${window.UI.escape(item.title)}" loading="lazy" class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
          <div class="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent"></div>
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
}

window.CatalogView = CatalogView;
