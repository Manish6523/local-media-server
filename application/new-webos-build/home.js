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
      const rawPool = featured.length > 0 ? featured : this.mediaItems;
      // Deduplicate by title so multi-episode shows don't skew random selection
      const heroPool = Object.values(
        rawPool.reduce((acc, item) => {
          const key = (item.title || '').trim().toLowerCase();
          if (key && !acc[key]) acc[key] = item;
          return acc;
        }, {})
      );

      if (heroPool.length > 0) {
        const randomIdx = Math.floor(Math.random() * heroPool.length);
        this.renderHero(heroPool[randomIdx]);
      }

      this.renderRails();
      window.nav.scan();
    } catch (err) {
      console.warn("Could not load library:", err);
    }
  }

  renderHero(item) {
    if (!item || (this.currentHero && String(this.currentHero.id) === String(item.id))) return;
    if (this.heroDebounceTimer) clearTimeout(this.heroDebounceTimer);
    this.heroDebounceTimer = setTimeout(() => {
      this._applyHero(item);
    }, 180);
  }

  _applyHero(item) {
    if (!item) return;
    this.currentHero = item;

    const bgImg = document.getElementById('hero-bg-img');
    const titleEl = document.getElementById('hero-title');
    const overviewEl = document.getElementById('hero-overview');
    const badgeType = document.getElementById('hero-badge-type');
    const badgeYear = document.getElementById('hero-badge-year');
    const badgeRating = document.getElementById('hero-badge-rating');
    const badgeGenre = document.getElementById('hero-badge-genre');

    gsap.killTweensOf([titleEl, overviewEl]);
    gsap.to([titleEl, overviewEl], {
      opacity: 0,
      y: 8,
      duration: 0.16,
      onComplete: () => {
        titleEl.innerText = item.title;
        overviewEl.innerText = item.overview || "High-bitrate cinema streaming directly from your local home network.";
        badgeType.innerText = item.type === "show" ? "TV SERIES" : "4K ULTRA HD";
        badgeYear.innerText = item.year || (item.release_date ? item.release_date.substring(0, 4) : "2024");
        
        const rawRating = item.rating ? item.rating.split('/')[0].trim() : "8.8";
        badgeRating.querySelector('span').innerText = !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : rawRating;
        badgeGenre.innerText = item.genres ? item.genres.split(',').slice(0, 3).join(' • ') : "Drama • Thriller";

        gsap.to([titleEl, overviewEl], { opacity: 1, y: 0, duration: 0.25 });
      }
    });

    const rawBg = item.backdrop || item.poster;
    const backdropSrc = rawBg ? window.API.resolveThumbUrl(rawBg, 1280) : '';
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
      const updateFavUi = (isFav, animate = false) => {
        const favIcon = favBtn.querySelector('svg') || favBtn.querySelector('i');
        if (isFav) {
          favBtn.style.background = 'rgba(244, 63, 94, 0.24)';
          favBtn.style.borderColor = 'rgba(251, 113, 133, 0.55)';
          if (favIcon) {
            favIcon.style.fill = '#f43f5e';
            favIcon.style.color = '#f43f5e';
          }
          favBtn.title = 'Liked';
        } else {
          favBtn.style.background = '';
          favBtn.style.borderColor = '';
          if (favIcon) {
            favIcon.style.fill = 'none';
            favIcon.style.color = '#ffffff';
          }
          favBtn.title = 'Toggle Favorite';
        }

        if (animate && window.gsap) {
          if (favIcon) {
            gsap.fromTo(
              favIcon,
              { scale: 0.55, rotation: isFav ? -12 : 0 },
              { scale: 1, rotation: 0, duration: 0.45, ease: 'back.out(2.8)' }
            );
          }
          gsap.fromTo(
            favBtn,
            { scale: 0.92 },
            { scale: 1, duration: 0.3, ease: 'power2.out' }
          );
        }
      };

      updateFavUi(Boolean(item.is_favorite), false);

      favBtn.onclick = async () => {
        const nextState = !Boolean(item.is_favorite);
        item.is_favorite = nextState ? 1 : 0;
        updateFavUi(nextState, true);
        try {
          await window.API.toggleFavorite(item.id, nextState);
        } catch (err) {
          console.error('Hero favorite toggle failed:', err);
          item.is_favorite = nextState ? 0 : 1;
          updateFavUi(!nextState, false);
        }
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
      const widthClass = isLandscape ? "w-[21rem] aspect-[16/9]" : "w-[12.5rem] aspect-[2/3]";

      // Direct multi-page link to detail.html
      card.href = `detail.html?id=${item.id}`;
      card.className = `media-card focusable shrink-0 relative rounded-2xl bg-[#14161c] border border-white/10 ${widthClass}`;

      const imgSrc = isLandscape
        ? (item.backdrop || item.poster ? window.API.resolveThumbUrl(item.backdrop || item.poster, 520) : '')
        : (item.poster ? window.API.resolveThumbUrl(item.poster, 340) : '');

      let progressHtml = '';
      if (showProgress && item.watch_progress && item.runtime) {
        const pct = Math.min(100, (item.watch_progress / (item.runtime * 60)) * 100);
        progressHtml = `
          <div class="absolute bottom-0 inset-x-0 h-1.5 bg-white/20 rounded-b-2xl overflow-hidden">
            <div class="h-full bg-gradient-to-r from-violet-500 to-sky-400" style="width: ${pct}%"></div>
          </div>
        `;
      }

      const subLabel = item.type === 'show'
        ? `Season ${item.season || 1} · Episode ${item.episode_start || 1}`
        : (item.year || 'Movie');

      card.innerHTML = `
        <div class="w-full h-full rounded-2xl overflow-hidden relative">
          <img src="${imgSrc}" alt="${item.title}" class="w-full h-full object-cover object-top" loading="lazy">
          <div class="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent flex flex-col justify-end p-3.5">
            <span class="text-xs sm:text-sm font-bold text-white truncate drop-shadow">${item.title}</span>
            <span class="text-[10px] sm:text-[11px] text-white/80 font-mono drop-shadow">${subLabel}</span>
          </div>
          ${progressHtml}
        </div>
      `;

      if (isLandscape && item.type === 'show') {
        const imgEl = card.querySelector('img');
        window.API.getEpisodeThumbnail(item.id)
          .then(data => {
            if (imgEl && data && data.thumbnail) {
              imgEl.src = window.API.resolveThumbUrl(data.thumbnail, 520);
            }
          })
          .catch(() => {});
      }
      scrollRow.appendChild(card);
    });

    section.appendChild(scrollRow);
    container.appendChild(section);
  }

  startAutoRotation() {
    if (this.rotationTimer) clearInterval(this.rotationTimer);
    if (localStorage.getItem('vidlock_auto_rotate') === 'false') return;
    this.rotationTimer = setInterval(() => {
      const rawPool = this.mediaItems.filter(m => m.backdrop && m.overview && m.available);
      const uniquePool = Object.values(
        rawPool.reduce((acc, item) => {
          const key = (item.title || '').trim().toLowerCase();
          if (key && !acc[key]) acc[key] = item;
          return acc;
        }, {})
      ).filter(m => !this.currentHero || m.title !== this.currentHero.title);

      if (uniquePool.length > 0) {
        const nextIdx = Math.floor(Math.random() * uniquePool.length);
        this.renderHero(uniquePool[nextIdx]);
      }
    }, 14000);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.homeApp = new HomeView();
});
