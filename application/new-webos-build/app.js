// VidLock LG webOS TV Complete Controller — Home, Tabs, Search, Details Modal, Episodes & Player

class HomeApp {
  constructor() {
    this.mediaItems = [];
    this.continueWatching = [];
    this.recentlyAdded = [];
    this.favorites = [];
    this.currentHero = null;
    this.currentIndex = 0;
    this.currentTab = 'home';
    this.rotationTimer = null;
    this.osdTimer = null;
    this.activePlayerMedia = null;
    this.availableAudioTracks = [];
    this.availableSubtitles = [];
    this.currentAudioIndex = 0;
    this.currentSubIndex = -1; // -1 = off
    this.init();
  }

  async init() {
    lucide.createIcons();
    this.initTopNavigation();
    this.initServerModal();
    this.initSearchModal();
    this.initPlayer();
    this.initDetailsModal();
    this.initWatchParty();
    this.updateServerPillLabel();
    await this.loadData();
    window.nav.scan();
    
    // Focus the Hero Play Now button on initial load so the sidebar starts collapsed
    const heroPlay = document.getElementById('hero-btn-play');
    const heroIdx = heroPlay ? window.nav.elements.indexOf(heroPlay) : -1;
    if (heroIdx !== -1) {
      window.nav.focus(heroIdx);
    } else {
      window.nav.focus(0);
    }
    
    // Ensure sidebar is explicitly closed initially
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

      // Hero Spotlight selection
      const featured = this.mediaItems.filter(m => m.backdrop && m.overview && m.available);
      const heroPool = featured.length > 0 ? featured : this.mediaItems;
      
      if (heroPool.length > 0) {
        this.currentHero = heroPool[0];
        this.renderHero(this.currentHero);
      } else {
        this.renderHero({
          title: "VidLock Media Server",
          overview: "Your private, self-hosted streaming library is ready. Connect and stream movies and series directly on your LG Smart TV.",
          year: 2026,
          rating: "9.8",
          genres: "Cinematography • Local Media",
          type: "movie",
          backdrop: ""
        });
      }

      // Render Active Tab Content
      this.renderCurrentTab();

      window.nav.scan();
    } catch (err) {
      console.warn("Could not load library data:", err);
      document.getElementById('hero-title').innerText = "Connect to VidLock Server";
      document.getElementById('hero-overview').innerText = `Make sure your VidLock host is running on port 2886 (${window.API.serverUrl}). Press the IP pill on top-right to configure.`;
    }
  }

  /* Navigation Tabs & Views */
  initTopNavigation() {
    const tabs = document.querySelectorAll('.nav-pill');
    tabs.forEach(tab => {
      tab.onclick = () => {
        const targetNav = tab.getAttribute('data-nav');
        this.switchTab(targetNav);
      };
    });

    const btnBack = document.getElementById('tab-view-btn-back');
    if (btnBack) {
      btnBack.onclick = () => this.switchTab('home');
    }

    const detailBtnBack = document.getElementById('detail-btn-back');
    if (detailBtnBack) {
      detailBtnBack.onclick = () => this.exitDetailPage();
    }
  }

  switchTab(tabName) {
    this.currentTab = tabName;
    const tabs = document.querySelectorAll('.nav-pill');
    tabs.forEach(t => {
      if (t.getAttribute('data-nav') === tabName) {
        t.classList.add('active-tab');
      } else {
        t.classList.remove('active-tab');
      }
    });

    this.renderCurrentTab();
    window.nav.scan();
    window.nav.focus(0);
  }

  renderCurrentTab() {
    const heroStage = document.getElementById('hero-stage');
    const railsContainer = document.getElementById('media-rails');
    const tabHeader = document.getElementById('tab-view-header');
    const tabTitle = document.getElementById('tab-view-title');
    const tabSubtitle = document.getElementById('tab-view-subtitle');
    const gridView = document.getElementById('media-grid-view');
    const partyView = document.getElementById('party-view');

    // Reset visibility
    heroStage.classList.add('hidden');
    railsContainer.classList.add('hidden');
    tabHeader.classList.add('hidden');
    gridView.classList.add('hidden');
    partyView.classList.add('hidden');

    if (this.currentTab === 'home') {
      heroStage.classList.remove('hidden');
      railsContainer.classList.remove('hidden');
      this.renderRails();
    } else if (this.currentTab === 'movies') {
      const movies = this.mediaItems.filter(m => m.type === 'movie');
      tabTitle.innerText = "Movies Library";
      tabSubtitle.innerText = `${movies.length} high-definition feature films available to stream`;
      tabHeader.classList.remove('hidden');
      gridView.classList.remove('hidden');
      this.renderGrid(movies, "poster");
    } else if (this.currentTab === 'shows') {
      const showMap = {};
      this.mediaItems.filter(m => m.type === 'show').forEach(s => {
        if (!showMap[s.title]) showMap[s.title] = s;
      });
      const shows = Object.values(showMap);
      tabTitle.innerText = "Television Series";
      tabSubtitle.innerText = `${shows.length} TV series available across all seasons`;
      tabHeader.classList.remove('hidden');
      gridView.classList.remove('hidden');
      this.renderGrid(shows, "landscape");
    } else if (this.currentTab === 'favorites') {
      const favs = this.mediaItems.filter(m => m.is_favorite);
      tabTitle.innerText = "Your Favorites";
      tabSubtitle.innerText = `${favs.length} titles saved to your personal collection`;
      tabHeader.classList.remove('hidden');
      gridView.classList.remove('hidden');
      this.renderGrid(favs, "poster");
    } else if (this.currentTab === 'party') {
      partyView.classList.remove('hidden');
    }

    lucide.createIcons();
  }

  renderGrid(items, variant = "poster") {
    const grid = document.getElementById('media-grid-view');
    grid.innerHTML = '';
    if (!items || items.length === 0) {
      grid.innerHTML = `<div class="col-span-full py-16 text-center text-white/40 text-sm">No items found in this section.</div>`;
      return;
    }

    const isLandscape = variant === "landscape";
    items.forEach(item => {
      const card = document.createElement('div');
      card.className = `media-card focusable relative rounded-2xl glass-panel border border-white/10 ${isLandscape ? 'aspect-[16/9]' : 'aspect-[2/3]'}`;

      const imgSrc = isLandscape
        ? (item.backdrop || item.poster ? window.API.resolveUrl(item.backdrop || item.poster) : '')
        : (item.poster ? window.API.resolveUrl(item.poster) : '');

      card.innerHTML = `
        <div class="w-full h-full rounded-2xl overflow-hidden relative">
          <img src="${imgSrc}" alt="${item.title}" class="w-full h-full object-cover object-top" loading="lazy">
          <div class="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent flex flex-col justify-end p-3.5">
            <span class="text-xs sm:text-sm font-bold text-white truncate drop-shadow">${item.title}</span>
            <span class="text-[10px] sm:text-[11px] text-white/70 font-mono drop-shadow">${item.year || (item.season ? 'Season ' + item.season : 'Movie')}</span>
          </div>
        </div>
      `;

      card.onclick = () => this.openDetailPage(item);
      grid.appendChild(card);
    });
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
      y: 12,
      duration: 0.25,
      ease: "power2.in",
      onComplete: () => {
        titleEl.innerText = item.title;
        overviewEl.innerText = item.overview || "High-bitrate cinema streaming directly from your local home network.";
        badgeType.innerText = item.type === "show" ? "TV SERIES" : "4K ULTRA HD";
        badgeYear.innerText = item.year || (item.release_date ? item.release_date.substring(0, 4) : "2024");
        
        const rawRating = item.rating ? item.rating.split('/')[0].trim() : "8.8";
        badgeRating.querySelector('span').innerText = !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : rawRating;
        badgeGenre.innerText = item.genres ? item.genres.split(',').slice(0, 3).join(' • ') : "Drama • Thriller";

        gsap.to([titleEl, overviewEl], {
          opacity: 1,
          y: 0,
          duration: 0.55,
          ease: "power3.out"
        });
      }
    });

    const backdropSrc = item.backdrop ? window.API.resolveUrl(item.backdrop) : (item.poster ? window.API.resolveUrl(item.poster) : '');
    if (backdropSrc) {
      gsap.to(bgImg, {
        opacity: 0,
        duration: 0.35,
        onComplete: () => {
          bgImg.src = backdropSrc;
          bgImg.onload = () => {
            gsap.fromTo(bgImg, 
              { opacity: 0, scale: 1 }, 
              { opacity: 0.85, scale: 1.04, duration: 1.2, ease: "power2.out" }
            );
          };
        }
      });
    }

    // Attach Hero Buttons — Overview opens Detail Page
    document.getElementById('hero-btn-play').onclick = () => this.playMedia(item);
    document.getElementById('hero-btn-details').onclick = () => this.openDetailPage(item);
    document.getElementById('hero-btn-fav').onclick = async () => {
      await window.API.toggleFavorite(item.id, !item.is_favorite);
      item.is_favorite = !item.is_favorite;
      this.loadData();
    };

    lucide.createIcons();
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

    // 1. Continue Watching Row (Landscape Cards)
    if (this.continueWatching.length > 0) {
      this.createRail(railsContainer, "Continue Watching", this.continueWatching, "landscape", true);
    }

    // 2. TV Series Row (Landscape Cards)
    if (shows.length > 0) {
      this.createRail(railsContainer, "TV Series", shows, "landscape", false);
    }

    // 3. Favorites Row
    if (this.favorites.length > 0) {
      this.createRail(railsContainer, "Your Favorites", this.favorites, "poster", false);
    }

    // 4. Genre Rows (Action, Sci-Fi, Comedy, Drama, Crime, Animation)
    const genres = ["Action", "Sci-Fi", "Comedy", "Drama", "Crime", "Animation"];
    genres.forEach(genre => {
      const genreMovies = movies.filter(m => m.genres && m.genres.toLowerCase().includes(genre.toLowerCase()));
      if (genreMovies.length > 0) {
        this.createRail(railsContainer, genre, genreMovies, "poster", false);
      }
    });

    // 5. All Movies Row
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
      const card = document.createElement('div');
      const isLandscape = variant === "landscape";
      const widthClass = isLandscape ? "w-[340px] aspect-[16/9]" : "w-[200px] aspect-[2/3]";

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

      card.onclick = () => this.openDetailPage(item);
      scrollRow.appendChild(card);
    });

    section.appendChild(scrollRow);
    container.appendChild(section);
  }

  openDetailPage(item) {
    if (!item) return;

    // Save exact scroll position and clicked element before opening detail page
    this.savedScrollY = window.scrollY;
    this.savedMediaItem = item;

    // Switch backdrop to the item's backdrop
    const bgImg = document.getElementById('hero-bg-img');
    const backdropSrc = item.backdrop ? window.API.resolveUrl(item.backdrop) : (item.poster ? window.API.resolveUrl(item.poster) : '');
    if (backdropSrc) {
      bgImg.src = backdropSrc;
    }

    // Populate Detail View Elements
    document.getElementById('detail-title').innerText = item.title;
    document.getElementById('detail-overview').innerText = item.overview || "High-bitrate cinema streaming directly from your local home network.";
    document.getElementById('detail-type-badge').innerText = item.type === "show" ? "TV SERIES" : "4K ULTRA HD";
    document.getElementById('detail-year-badge').innerText = item.year || (item.release_date ? item.release_date.substring(0, 4) : "2024");
    
    const rawRating = item.rating ? item.rating.split('/')[0].trim() : "8.8";
    document.getElementById('detail-rating-badge').querySelector('span').innerText = !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : rawRating;
    document.getElementById('detail-genres-badge').innerText = item.genres ? item.genres.split(',').slice(0, 3).join(' • ') : "Drama • Thriller";

    // Detail Action Buttons
    const btnPlay = document.getElementById('detail-btn-play');
    btnPlay.onclick = () => this.playMedia(item);

    const btnFav = document.getElementById('detail-btn-fav');
    btnFav.onclick = async () => {
      await window.API.toggleFavorite(item.id, !item.is_favorite);
      item.is_favorite = !item.is_favorite;
      this.loadData();
    };

    // Episodes list if show
    const epSection = document.getElementById('detail-episodes-section');
    const epList = document.getElementById('detail-episodes-list');
    const epCount = document.getElementById('detail-episodes-count');

    if (item.type === "show") {
      const episodes = this.mediaItems.filter(m => m.type === "show" && m.title.toLowerCase() === item.title.toLowerCase())
        .sort((a, b) => (a.season - b.season) || (a.episode_start - b.episode_start));

      epCount.innerText = `${episodes.length} episodes`;
      epList.innerHTML = '';

      episodes.forEach((ep) => {
        const epRow = document.createElement('button');
        epRow.className = "focusable flex items-center justify-between p-3.5 rounded-2xl glass-pill text-left w-full hover:bg-white/15";
        epRow.innerHTML = `
          <div class="flex items-center gap-3.5">
            <span class="w-9 h-9 rounded-xl bg-white/10 flex items-center justify-center font-mono text-xs font-bold text-violet-300 shrink-0">
              S${ep.season}E${ep.episode_start}
            </span>
            <div class="flex flex-col">
              <span class="text-xs sm:text-sm font-bold text-white">${ep.filename ? ep.filename.replace(/\.[^/.]+$/, '') : ep.title}</span>
              <span class="text-[11px] text-white/50 font-mono">${ep.runtime ? ep.runtime + ' mins' : '1080p NF WEB-DL'}</span>
            </div>
          </div>
          <i data-lucide="play" class="w-4 h-4 text-white/70 mr-2"></i>
        `;
        epRow.onclick = () => this.playMedia(ep);
        epList.appendChild(epRow);
      });

      epSection.classList.remove('hidden');
    } else {
      epSection.classList.add('hidden');
    }

    // Hide main content views and reveal detail page view
    document.getElementById('hero-stage').classList.add('hidden');
    document.getElementById('media-rails').classList.add('hidden');
    document.getElementById('media-grid-view').classList.add('hidden');
    document.getElementById('tab-view-header').classList.add('hidden');
    document.getElementById('party-view').classList.add('hidden');
    document.getElementById('detail-page-view').classList.remove('hidden');

    window.scrollTo({ top: 0, behavior: 'instant' });
    lucide.createIcons();
    window.nav.scan();
    const idx = window.nav.elements.indexOf(btnPlay);
    if (idx !== -1) window.nav.focus(idx);
  }

  exitDetailPage() {
    // 1. Hide detail page view
    document.getElementById('detail-page-view').classList.add('hidden');

    // 2. Unhide previous view container without wiping/re-rendering DOM elements
    if (this.currentTab === 'home') {
      document.getElementById('hero-stage').classList.remove('hidden');
      document.getElementById('media-rails').classList.remove('hidden');
    } else if (this.currentTab === 'movies' || this.currentTab === 'shows' || this.currentTab === 'favorites') {
      document.getElementById('tab-view-header').classList.remove('hidden');
      document.getElementById('media-grid-view').classList.remove('hidden');
    } else if (this.currentTab === 'party') {
      document.getElementById('party-view').classList.remove('hidden');
    }

    // 3. Rescan visible interactive elements
    window.nav.scan();

    // 4. Restore exact scroll position
    if (typeof this.savedScrollY === 'number') {
      window.scrollTo({ top: this.savedScrollY, behavior: 'instant' });
    }

    // 5. Restore focus to the exact card that was clicked
    let restored = false;
    if (window.nav.lastContentElement && window.nav.elements.includes(window.nav.lastContentElement)) {
      const idx = window.nav.elements.indexOf(window.nav.lastContentElement);
      if (idx !== -1) {
        window.nav.focus(idx);
        restored = true;
      }
    }

    if (!restored && this.savedMediaItem) {
      // Find card with matching media id or title
      const matchingCard = window.nav.elements.find(el => 
        el.classList.contains('media-card') && el.innerText.includes(this.savedMediaItem.title)
      );
      if (matchingCard) {
        const idx = window.nav.elements.indexOf(matchingCard);
        if (idx !== -1) {
          window.nav.focus(idx);
          restored = true;
        }
      }
    }

    if (!restored) {
      const defaultEl = document.getElementById('hero-btn-play') || window.nav.elements[0];
      if (defaultEl) {
        const idx = window.nav.elements.indexOf(defaultEl);
        if (idx !== -1) window.nav.focus(idx);
      }
    }

    // Ensure sidebar remains collapsed
    const sidebar = document.getElementById('sidebar-nav');
    if (sidebar) sidebar.classList.remove('sidebar-expanded');
  }

  initDetailsModal() {
    const modal = document.getElementById('details-modal');
    const btnClose = document.getElementById('btn-close-details');
    if (btnClose) {
      btnClose.onclick = () => {
        modal.classList.add('opacity-0');
        setTimeout(() => modal.classList.add('hidden'), 300);
        window.nav.scan();
        window.nav.focus(0);
      };
    }
  }

  openDetailsModal(item) {
    if (!item) return;
    const modal = document.getElementById('details-modal');
    document.getElementById('modal-title').innerText = item.title;
    document.getElementById('modal-overview').innerText = item.overview || "No overview available for this title.";
    document.getElementById('modal-type-badge').innerText = item.type === "show" ? "SERIES" : "MOVIE";
    document.getElementById('modal-year-badge').innerText = item.year || "2024";
    document.getElementById('modal-rating-badge').innerText = `★ ${item.rating ? item.rating.split('/')[0].trim() : '8.5'}`;
    document.getElementById('modal-genres').innerText = item.genres || "";

    const btnPlay = document.getElementById('modal-btn-play');
    btnPlay.onclick = () => {
      modal.classList.add('hidden');
      this.playMedia(item);
    };

    const btnFav = document.getElementById('modal-btn-favorite');
    const favText = document.getElementById('modal-fav-text');
    favText.innerText = item.is_favorite ? "Favorited" : "Favorite";
    btnFav.onclick = async () => {
      await window.API.toggleFavorite(item.id, !item.is_favorite);
      item.is_favorite = !item.is_favorite;
      favText.innerText = item.is_favorite ? "Favorited" : "Favorite";
      this.loadData();
    };

    // If series, list episodes from the library
    const episodesContainer = document.getElementById('modal-episodes-container');
    const episodesList = document.getElementById('modal-episodes-list');
    const episodesCount = document.getElementById('modal-episodes-count');

    if (item.type === "show") {
      const episodes = this.mediaItems.filter(m => m.type === "show" && m.title.toLowerCase() === item.title.toLowerCase())
        .sort((a, b) => (a.season - b.season) || (a.episode_start - b.episode_start));

      episodesCount.innerText = `${episodes.length} episodes`;
      episodesList.innerHTML = '';

      episodes.forEach((ep) => {
        const epRow = document.createElement('button');
        epRow.className = "focusable flex items-center justify-between p-3 rounded-xl glass-pill text-left w-full hover:bg-white/15";
        epRow.innerHTML = `
          <div class="flex items-center gap-3">
            <span class="w-8 h-8 rounded-lg bg-white/10 flex items-center justify-center font-mono text-xs font-bold text-violet-300">
              S${ep.season}E${ep.episode_start}
            </span>
            <div class="flex flex-col">
              <span class="text-xs font-bold text-white">${ep.filename ? ep.filename.replace(/\.[^/.]+$/, '') : ep.title}</span>
              <span class="text-[10px] text-white/40 font-mono">${ep.runtime ? ep.runtime + ' mins' : '1080p NF WEB-DL'}</span>
            </div>
          </div>
          <i data-lucide="play" class="w-4 h-4 text-white/70"></i>
        `;
        epRow.onclick = () => {
          modal.classList.add('hidden');
          this.playMedia(ep);
        };
        episodesList.appendChild(epRow);
      });

      episodesContainer.classList.remove('hidden');
    } else {
      episodesContainer.classList.add('hidden');
    }

    modal.classList.remove('hidden');
    setTimeout(() => modal.classList.remove('opacity-0'), 10);
    window.nav.scan();
    const idx = window.nav.elements.indexOf(btnPlay);
    if (idx !== -1) window.nav.focus(idx);
    lucide.createIcons();
  }

  /* Search Modal */
  initSearchModal() {
    const searchModal = document.getElementById('search-modal');
    const btnSearch = document.getElementById('btn-search');
    const btnCloseSearch = document.getElementById('btn-close-search');
    const inputSearch = document.getElementById('input-search');
    const resultsGrid = document.getElementById('search-results-grid');
    const emptyState = document.getElementById('search-empty-state');

    const openSearch = () => {
      searchModal.classList.remove('hidden');
      setTimeout(() => searchModal.classList.remove('opacity-0'), 10);
      inputSearch.value = '';
      resultsGrid.innerHTML = '';
      emptyState.innerText = "Search your library by typing above";
      emptyState.classList.remove('hidden');
      window.nav.scan();
      const idx = window.nav.elements.indexOf(inputSearch);
      if (idx !== -1) window.nav.focus(idx);
    };

    const closeSearch = () => {
      searchModal.classList.add('opacity-0');
      setTimeout(() => searchModal.classList.add('hidden'), 300);
      window.nav.scan();
      window.nav.focus(0);
    };

    // Popups disabled for now except settings
    // if (btnSearch) btnSearch.onclick = openSearch;
    if (btnCloseSearch) btnCloseSearch.onclick = closeSearch;

    let debounceTimer = null;
    inputSearch.oninput = () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        const q = inputSearch.value.trim().toLowerCase();
        if (!q) {
          resultsGrid.innerHTML = '';
          emptyState.innerText = "Search your library by typing above";
          emptyState.classList.remove('hidden');
          return;
        }

        const matches = this.mediaItems.filter(m => 
          (m.title && m.title.toLowerCase().includes(q)) ||
          (m.genres && m.genres.toLowerCase().includes(q)) ||
          (m.overview && m.overview.toLowerCase().includes(q))
        );

        resultsGrid.innerHTML = '';
        if (matches.length === 0) {
          emptyState.innerText = `No results found for "${q}"`;
          emptyState.classList.remove('hidden');
        } else {
          emptyState.classList.add('hidden');
          matches.forEach(item => {
            const card = document.createElement('div');
            card.className = "media-card focusable relative rounded-xl overflow-hidden glass-panel aspect-[2/3] border border-white/10";
            card.innerHTML = `
              <img src="${item.poster ? window.API.resolveUrl(item.poster) : ''}" alt="${item.title}" class="w-full h-full object-cover">
              <div class="absolute inset-0 bg-gradient-to-t from-black/90 via-transparent to-transparent flex flex-col justify-end p-2.5">
                <span class="text-xs font-bold text-white truncate">${item.title}</span>
                <span class="text-[10px] text-white/50 font-mono">${item.year || 'Movie'}</span>
              </div>
            `;
            card.onclick = () => {
              closeSearch();
              this.openDetailsModal(item);
            };
            resultsGrid.appendChild(card);
          });
        }
        window.nav.scan();
      }, 250);
    };
  }

  /* Watch Party Joining */
  initWatchParty() {
    const inputCode = document.getElementById('input-party-code');
    const btnJoin = document.getElementById('btn-party-join');
    const statusMsg = document.getElementById('party-status-msg');

    if (btnJoin && inputCode) {
      btnJoin.onclick = () => {
        const code = inputCode.value.trim().toUpperCase();
        if (code.length < 4) {
          statusMsg.className = "text-xs text-rose-400 mt-4";
          statusMsg.innerText = "Please enter a valid 6-character room code";
          return;
        }
        statusMsg.className = "text-xs text-amber-300 mt-4";
        statusMsg.innerText = `Connecting to room ${code}...`;

        setTimeout(() => {
          statusMsg.className = "text-xs text-emerald-400 mt-4";
          statusMsg.innerText = `Joined room ${code}! Synchronizing stream...`;
          // Connect to room if first media available
          if (this.mediaItems.length > 0) {
            this.playMedia(this.mediaItems[0]);
          }
        }, 1200);
      };
    }
  }

  /* Fullscreen Video Player */
  initPlayer() {
    const video = document.getElementById('tv-video');
    const btnBack = document.getElementById('player-btn-back');
    const btnPlayPause = document.getElementById('player-btn-playpause');
    const btnRewind = document.getElementById('player-btn-rewind');
    const btnForward = document.getElementById('player-btn-forward');
    const btnAudio = document.getElementById('player-btn-audio');
    const btnSubs = document.getElementById('player-btn-subs');
    const scrubberTrack = document.getElementById('player-scrubber-track');

    if (btnBack) btnBack.onclick = () => this.exitPlayer();

    if (btnPlayPause) {
      btnPlayPause.onclick = () => {
        if (video.paused) {
          video.play();
          document.getElementById('player-playpause-icon').setAttribute('data-lucide', 'pause');
        } else {
          video.pause();
          document.getElementById('player-playpause-icon').setAttribute('data-lucide', 'play');
        }
        lucide.createIcons();
        this.triggerOSD();
      };
    }

    if (btnRewind) {
      btnRewind.onclick = () => {
        video.currentTime = Math.max(0, video.currentTime - 10);
        this.triggerOSD();
      };
    }

    if (btnForward) {
      btnForward.onclick = () => {
        video.currentTime = Math.min(video.duration, video.currentTime + 10);
        this.triggerOSD();
      };
    }

    if (scrubberTrack) {
      scrubberTrack.onclick = (e) => {
        if (!video.duration) return;
        const rect = scrubberTrack.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const ratio = Math.max(0, Math.min(1, clickX / rect.width));
        video.currentTime = ratio * video.duration;
        this.triggerOSD();
      };
    }

    // Audio & Subtitle Cycle Switching
    if (btnAudio) {
      btnAudio.onclick = () => {
        if (this.availableAudioTracks.length > 0) {
          this.currentAudioIndex = (this.currentAudioIndex + 1) % this.availableAudioTracks.length;
          const track = this.availableAudioTracks[this.currentAudioIndex];
          document.getElementById('player-audio-label').innerText = track.label || `Audio ${this.currentAudioIndex + 1}`;
        }
        this.triggerOSD();
      };
    }

    if (btnSubs) {
      btnSubs.onclick = () => {
        if (this.availableSubtitles.length > 0) {
          this.currentSubIndex = (this.currentSubIndex + 2) % (this.availableSubtitles.length + 1) - 1;
          const subLabel = document.getElementById('player-subs-label');
          if (this.currentSubIndex === -1) {
            subLabel.innerText = "Subtitles: Off";
          } else {
            const sub = this.availableSubtitles[this.currentSubIndex];
            subLabel.innerText = sub.label || `Subs: ${sub.language || 'EN'}`;
          }
        } else {
          document.getElementById('player-subs-label').innerText = "No Subs";
        }
        this.triggerOSD();
      };
    }

    video.ontimeupdate = () => {
      if (!video.duration) return;
      const cur = video.currentTime;
      const dur = video.duration;
      const pct = (cur / dur) * 100;
      document.getElementById('player-progress-bar').style.width = `${pct}%`;
      document.getElementById('player-cur-time').innerText = this.formatTime(cur);
      document.getElementById('player-dur-time').innerText = this.formatTime(dur);

      // Save watch progress to server every 10 seconds
      if (this.activePlayerMedia && Math.floor(cur) % 10 === 0) {
        window.API.saveProgress(this.activePlayerMedia.id, Math.floor(cur), Math.floor(dur));
      }
    };
  }

  async playMedia(item) {
    if (!item) return;
    this.activePlayerMedia = item;
    const playerContainer = document.getElementById('player-container');
    const video = document.getElementById('tv-video');
    const titleEl = document.getElementById('player-title');

    titleEl.innerText = item.title;
    video.src = `${window.API.serverUrl}/api/stream?id=${item.id}`;
    
    // Load audio & subtitles in background
    window.API.getAudioTracks(item.id).then(res => {
      this.availableAudioTracks = Array.isArray(res) ? res : [];
      if (this.availableAudioTracks.length > 0) {
        document.getElementById('player-audio-label').innerText = this.availableAudioTracks[0].label || 'Default Audio';
      }
    }).catch(() => {});

    window.API.getSubtitles(item.id).then(res => {
      this.availableSubtitles = Array.isArray(res) ? res : [];
      document.getElementById('player-subs-label').innerText = this.availableSubtitles.length > 0 ? "Subtitles: Off" : "No Subs";
    }).catch(() => {});

    playerContainer.classList.remove('hidden');
    setTimeout(() => playerContainer.classList.remove('opacity-0'), 10);

    video.play().catch(() => {});
    this.triggerOSD();

    window.nav.scan();
    const playPauseBtn = document.getElementById('player-btn-playpause');
    const idx = window.nav.elements.indexOf(playPauseBtn);
    if (idx !== -1) window.nav.focus(idx);
  }

  exitPlayer() {
    const playerContainer = document.getElementById('player-container');
    const video = document.getElementById('tv-video');
    video.pause();
    video.src = '';
    this.activePlayerMedia = null;

    playerContainer.classList.add('opacity-0');
    setTimeout(() => playerContainer.classList.add('hidden'), 300);

    window.nav.scan();
    window.nav.focus(0);
    this.loadData();
  }

  triggerOSD() {
    const osd = document.getElementById('player-osd');
    osd.style.opacity = '1';
    if (this.osdTimer) clearTimeout(this.osdTimer);
    this.osdTimer = setTimeout(() => {
      osd.style.opacity = '0';
    }, 4500);
  }

  formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return "0:00";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  startAutoRotation() {
    if (this.rotationTimer) clearInterval(this.rotationTimer);
    this.rotationTimer = setInterval(() => {
      if (this.currentTab !== 'home') return;
      const heroPool = this.mediaItems.filter(m => m.backdrop && m.overview && m.available);
      if (heroPool.length > 1) {
        this.currentIndex = (this.currentIndex + 1) % heroPool.length;
        this.renderHero(heroPool[this.currentIndex]);
      }
    }, 12000);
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
        statusMsg.className = "text-xs text-center font-medium text-white/50";
        statusMsg.innerText = "Connecting to server...";
        try {
          const testUrl = inputIp.value.trim().replace(/\/+$/, '');
          const res = await fetch(`${testUrl}/api/system-info`, { cache: 'no-store' });
          if (res.ok) {
            statusMsg.className = "text-xs text-center font-medium text-emerald-400";
            statusMsg.innerText = "✓ Server connected successfully!";
          } else {
            statusMsg.className = "text-xs text-center font-medium text-amber-400";
            statusMsg.innerText = `Reachable but returned HTTP ${res.status}`;
          }
        } catch {
          statusMsg.className = "text-xs text-center font-medium text-rose-400";
          statusMsg.innerText = "✗ Could not reach server at this address";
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

    window.onTVBack = () => {
      const player = document.getElementById('player-container');
      const details = document.getElementById('details-modal');
      const searchModal = document.getElementById('search-modal');
      const serverModal = document.getElementById('server-modal');

      if (!player.classList.contains('hidden')) {
        this.exitPlayer();
      } else if (!document.getElementById('detail-page-view').classList.contains('hidden')) {
        this.exitDetailPage();
      } else if (!serverModal.classList.contains('hidden')) {
        closeModal();
      } else {
        // If on content rails, pressing Back opens & focuses the sidebar navigation
        const currentFocus = window.nav.getCurrent();
        if (currentFocus && !currentFocus.closest('#sidebar-nav')) {
          const activeNav = document.querySelector('#sidebar-nav .nav-pill.active-tab') || document.querySelector('#sidebar-nav .nav-pill');
          if (activeNav) {
            const idx = window.nav.elements.indexOf(activeNav);
            if (idx !== -1) window.nav.focus(idx);
          }
        } else if (this.currentTab !== 'home') {
          this.switchTab('home');
        }
      }
    };
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.app = new HomeApp();
});
