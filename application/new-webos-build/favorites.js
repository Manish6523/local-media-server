// VidLock Apple TV+ Favorites View Controller
class FavoritesView {
  constructor() {
    this.items = [];
    this.activeType = 'all'; // 'all' | 'movie' | 'show'
    this.spotlight = new window.Spotlight();
    this.init();
  }

  async init() {
    if (window.lucide) lucide.createIcons();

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
      const [favorites, library] = await Promise.all([
        window.API.get(`/api/favorites?t=${Date.now()}`),
        window.API.getMedia()
      ]);
      this.items = window.UI.groupTitles(Array.isArray(favorites) ? favorites : [], library);
      this.renderGrid();
      this.spotlight.follow(id => this.items.find(i => String(i.id) === String(id)));
      if (this.items.length > 0) this.spotlight.show(this.items[0]);
    } catch (err) {
      document.getElementById('fav-subtitle').innerText = 'Could not load favorites';
      window.UI.showLoadError(err);
      return;
    }

    window.nav.scan();
    window.nav.focusElement(document.querySelector('.media-card'));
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
          <div class="absolute top-2.5 left-2.5 w-6 h-6 rounded-full bg-black/50 backdrop-blur-md flex items-center justify-center text-rose-400">
            <i data-lucide="heart" class="w-3.5 h-3.5 fill-current"></i>
          </div>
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

    if (window.lucide) lucide.createIcons();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.favoritesApp = new FavoritesView();
});
