// Home Screen Controller
class HomeView {
  constructor() {
    this.mediaItems = [];
    this.continueWatching = [];
    this.recentlyAdded = [];
    this.favorites = [];
    this.currentHero = null;
    this.rotationTimer = null;
    this.init();
  }

  async init() {
    lucide.createIcons();
    this.initServerModal();
    this.updateServerPillLabel();
    await this.loadData();
    window.nav.scan();

    const heroPlay = document.getElementById('hero-btn-play');
    if (heroPlay) {
      const idx = window.nav.elements.indexOf(heroPlay);
      if (idx !== -1) window.nav.focus(idx);
    } else {
      window.nav.focus(0);
    }

    const sidebar = document.getElementById('sidebar-nav');
    if (sidebar) sidebar.classList.remove('sidebar-expanded');
    this.startAutoRotation();
  }

  updateServerPillLabel() {
    const label = document.getElementById('label-server-ip');
    if (label) {
      try {
        const u = new URL(window.API.serverUrl);
        label.innerText = `${u.hostname}:${u.port || '80'}`;
      } catch {
        label.innerText = window.API.serverUrl.replace(/^https?:\/\//, '');
      }
    }
  }

  async loadData() {
    try {
      const feed = await window.API.getHomeFeed();
      this.mediaItems = feed.media || [];
      this.continueWatching = feed.continueWatching || [];
      this.recentlyAdded = feed.recentlyAdded || [];
      this.favorites = feed.favorites || [];

      const featured = this.mediaItems.filter(m => m.backdrop && m.overview && m.available);
      const heroPool = featured.length > 0 ? featured : this.mediaItems;

      if (heroPool.length > 0) {
        this.renderHero(heroPool[0]);
      }

      this.renderRails();
      window.nav.scan();
    } catch (err) {
      console.warn("Could not load library:", err);
    }
  }

  renderHero(item) {
    if (!item) return;
    this.currentHero = item;

    const bgImg = document.getElementById('hero-bg-img');
    const titleEl = document.getElementById('hero-title');
    const overviewEl = document.getElementById('hero-overview');
    const badgeType = document.getElementById('hero-badge-type');
    const badgeYear = document.getElementById('hero-badge-year');
    const badgeRating = document.getElementById('hero-badge-rating');
    const badgeGenre = document.getElementById('hero-badge-genre');

    gsap.to([titleEl, overviewEl], {
      opacity: 0,
      y: 10,
      duration: 0.25,
      onComplete: () => {
        titleEl.innerText = item.title;
        overviewEl.innerText = item.overview || "High-bitrate cinema streaming directly from your local home network.";
        badgeType.innerText = item.type === "show" ? "TV SERIES" : "4K ULTRA HD";
        badgeYear.innerText = item.year || (item.release_date ? item.release_date.substring(0, 4) : "2024");
        
        const rawRating = item.rating ? item.rating.split('/')[0].trim() : "8.8";
        badgeRating.querySelector('span').innerText = !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : rawRating;
        badgeGenre.innerText = item.genres ? item.genres.split(',').slice(0, 3).join(' • ') : "Drama • Thriller";

        gsap.to([titleEl, overviewEl], { opacity: 1, y: 0, duration: 0.5 });
      }
    });

    const backdropSrc = item.backdrop ? window.API.resolveUrl(item.backdrop) : (item.poster ? window.API.resolveUrl(item.poster) : '');
    if (backdropSrc) {
      bgImg.src = backdropSrc;
    }

    // Hero Links to player.html and detail.html
    const playBtn = document.getElementById('hero-btn-play');
    const detailsBtn = document.getElementById('hero-btn-details');
    if (playBtn) playBtn.href = `player.html?id=${item.id}&title=${encodeURIComponent(item.title)}`;
    if (detailsBtn) detailsBtn.href = `detail.html?id=${item.id}`;

    const favBtn = document.getElementById('hero-btn-fav');
    if (favBtn) {
      favBtn.onclick = async () => {
        await window.API.toggleFavorite(item.id, !item.is_favorite);
        item.is_favorite = !item.is_favorite;
        this.loadData();
      };
    }
  }

  renderRails() {
    const railsContainer = document.getElementById('media-rails');
    if (!railsContainer) return;
    railsContainer.innerHTML = '';

    const movies = this.mediaItems.filter(m => m.type === "movie");
    const shows = Object.values(
      this.mediaItems.filter(m => m.type === "show").reduce((acc, show) => {
        if (!acc[show.title]) acc[show.title] = show;
        return acc;
      }, {})
    );

    if (this.continueWatching.length > 0) {
      this.createRail(railsContainer, "Continue Watching", this.continueWatching, "landscape", true);
    }
    if (shows.length > 0) {
      this.createRail(railsContainer, "TV Series", shows, "landscape", false);
    }
    if (this.favorites.length > 0) {
      this.createRail(railsContainer, "Your Favorites", this.favorites, "poster", false);
    }

    const genres = ["Action", "Sci-Fi", "Comedy", "Drama", "Crime", "Animation"];
    genres.forEach(genre => {
      const genreMovies = movies.filter(m => m.genres && m.genres.toLowerCase().includes(genre.toLowerCase()));
      if (genreMovies.length > 0) {
        this.createRail(railsContainer, genre, genreMovies, "poster", false);
      }
    });

    if (movies.length > 0) {
      this.createRail(railsContainer, "All Movies", movies, "poster", false);
    }
    lucide.createIcons();
  }

  createRail(container, title, items, variant = "poster", showProgress = false) {
    const section = document.createElement('div');
    section.className = "flex flex-col gap-4";

    const header = document.createElement('div');
    header.className = "flex items-baseline justify-between";
    header.innerHTML = `
      <h2 class="font-display text-2xl font-bold tracking-tight text-white">${title}</h2>
      <span class="text-xs font-mono text-white/40">${items.length} titles</span>
    `;
    section.appendChild(header);

    const scrollRow = document.createElement('div');
    scrollRow.className = "flex gap-6 overflow-x-auto overflow-y-visible pt-4 pb-8 px-3 scrollbar-none";
    scrollRow.style.scrollbarWidth = "none";

    items.forEach(item => {
      const card = document.createElement('a');
      const isLandscape = variant === "landscape";
      const widthClass = isLandscape ? "w-[340px] aspect-[16/9]" : "w-[200px] aspect-[2/3]";

      // Direct multi-page link to detail.html
      card.href = `detail.html?id=${item.id}`;
      card.className = `media-card focusable shrink-0 relative rounded-2xl glass-panel border border-white/10 ${widthClass}`;

      const imgSrc = isLandscape
        ? (item.backdrop || item.poster ? window.API.resolveUrl(item.backdrop || item.poster) : '')
        : (item.poster ? window.API.resolveUrl(item.poster) : '');

      let progressHtml = '';
      if (showProgress && item.watch_progress && item.runtime) {
        const pct = Math.min(100, (item.watch_progress / (item.runtime * 60)) * 100);
        progressHtml = `
          <div class="absolute bottom-0 inset-x-0 h-1.5 bg-white/20 rounded-b-2xl overflow-hidden">
            <div class="h-full bg-gradient-to-r from-violet-500 to-sky-400" style="width: ${pct}%"></div>
          </div>
        `;
      }

      card.innerHTML = `
        <div class="w-full h-full rounded-2xl overflow-hidden relative">
          <img src="${imgSrc}" alt="${item.title}" class="w-full h-full object-cover object-top" loading="lazy">
          <div class="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent flex flex-col justify-end p-3.5">
            <span class="text-xs sm:text-sm font-bold text-white truncate drop-shadow">${item.title}</span>
            <span class="text-[10px] sm:text-[11px] text-white/70 font-mono drop-shadow">${item.year || (item.season ? 'Season ' + item.season : 'Movie')}</span>
          </div>
          ${progressHtml}
        </div>
      `;
      scrollRow.appendChild(card);
    });

    section.appendChild(scrollRow);
    container.appendChild(section);
  }

  startAutoRotation() {
    if (this.rotationTimer) clearInterval(this.rotationTimer);
    this.rotationTimer = setInterval(() => {
      const heroPool = this.mediaItems.filter(m => m.backdrop && m.overview && m.available);
      if (heroPool.length > 1) {
        const nextIdx = Math.floor(Math.random() * heroPool.length);
        this.renderHero(heroPool[nextIdx]);
      }
    }, 14000);
  }

  initServerModal() {
    const modal = document.getElementById('server-modal');
    const btnPill = document.getElementById('btn-server-pill');
    const btnSettings = document.getElementById('btn-settings');
    const btnClose = document.getElementById('btn-close-modal');
    const btnSave = document.getElementById('btn-save-server');
    const btnTest = document.getElementById('btn-test-connection');
    const inputIp = document.getElementById('input-server-ip');
    const statusMsg = document.getElementById('modal-status-msg');

    if (!modal) return;
    inputIp.value = window.API.serverUrl;

    const openModal = () => {
      modal.classList.remove('hidden');
      setTimeout(() => modal.classList.remove('opacity-0'), 10);
      window.nav.scan();
      const idx = window.nav.elements.indexOf(inputIp);
      if (idx !== -1) window.nav.focus(idx);
    };

    const closeModal = () => {
      modal.classList.add('opacity-0');
      setTimeout(() => modal.classList.add('hidden'), 300);
      window.nav.scan();
      window.nav.focus(0);
    };

    if (btnPill) btnPill.onclick = openModal;
    if (btnSettings) btnSettings.onclick = openModal;
    if (btnClose) btnClose.onclick = closeModal;

    document.querySelectorAll('.btn-preset').forEach(btn => {
      btn.onclick = () => { inputIp.value = btn.getAttribute('data-ip'); };
    });

    if (btnTest) {
      btnTest.onclick = async () => {
        statusMsg.innerText = "Connecting...";
        try {
          const testUrl = inputIp.value.trim().replace(/\/+$/, '');
          const res = await fetch(`${testUrl}/api/system-info`, { cache: 'no-store' });
          statusMsg.innerText = res.ok ? "✓ Connected successfully!" : `HTTP ${res.status}`;
        } catch {
          statusMsg.innerText = "✗ Could not reach server";
        }
      };
    }

    if (btnSave) {
      btnSave.onclick = async () => {
        const newUrl = inputIp.value.trim().replace(/\/+$/, '');
        window.API.setServerUrl(newUrl);
        this.updateServerPillLabel();
        closeModal();
        await this.loadData();
      };
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.homeApp = new HomeView();
});
