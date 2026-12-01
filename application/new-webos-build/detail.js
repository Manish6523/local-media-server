// VidLock Detail View Controller (Movies & Series)
class DetailView {
  constructor() {
    const params = new URLSearchParams(window.location.search);
    this.mediaId = params.get('id');
    this.imdbId = params.get('imdb');
    this.onlineType = params.get('type') || 'movie';

    this.mediaItem = null;
    this.allMedia = [];
    this.seriesEpisodes = [];
    this.tvmazeEpisodes = [];
    this.selectedSeason = 1;
    this.config = {
      showPlayOnPc: false,
      enableAutoTrailerBg: false
    };
    this.isTrailerHidden = false;
    this.previewTimer = null;
    this.activePreview = null;
    this.init();
  }

  async init() {
    if (window.lucide) lucide.createIcons();

    const serverLabel = document.getElementById('label-server-ip');
    if (serverLabel && window.API) {
      serverLabel.innerText = window.API.serverUrl.replace(/^https?:\/\//, '');
    }

    if (!this.mediaId && !this.imdbId) {
      window.location.href = 'index.html';
      return;
    }

    try {
      // Load server config & media library in parallel
      const [configData, feed] = await Promise.all([
        window.API.getConfig().catch(() => ({})),
        window.API.getHomeFeed().catch(() => ({ media: [] }))
      ]);

      this.config = configData || {};
      this.allMedia = feed.media || [];

      if (this.imdbId) {
        // Online Details mode (?imdb=tt...&type=movie|show)
        const onlineData = await window.API.getOnlineDetails(this.imdbId, this.onlineType);
        if (onlineData && !onlineData.error) {
          this.mediaItem = onlineData;
        }
      } else {
        // Local Library mode (?id=...)
        this.mediaItem = this.allMedia.find(m => String(m.id) === String(this.mediaId));
      }

      if (!this.mediaItem) {
        document.getElementById('detail-title').innerText = "Title Not Found";
        return;
      }

      this.renderHero();

      if (this.mediaItem.type === "show" || (this.imdbId && this.onlineType === "show")) {
        await this.setupSeriesView();
      } else {
        this.setupMovieView();
      }

      // Fetch real codec/tier info & setup optional features for local available media
      const targetId = this.getPrimaryPlayableId();
      if (this.mediaItem.source !== "online" && targetId) {
        this.loadMediaInfo(targetId);
        this.setupAutoTrailer(targetId);
      }

      // Setup episode focus video preview listener
      this.setupFocusPreviewListener();

      // Re-scan focusable elements for remote D-pad navigation
      window.nav.scan();

      // Focus primary play button
      const btnPlay = document.getElementById('detail-btn-play');
      if (btnPlay) {
        const idx = window.nav.elements.indexOf(btnPlay);
        if (idx !== -1) window.nav.focus(idx);
      }
    } catch (err) {
      console.error("Detail init failed:", err);
    }
  }

  getPrimaryPlayableId() {
    if (this.mediaItem.type === "show") {
      const inProgress = this.seriesEpisodes.find(e => (e.watch_progress || 0) > 0 && !e.is_watched && e.available);
      const firstAvail = inProgress || this.seriesEpisodes.find(e => e.available) || this.seriesEpisodes[0];
      return firstAvail ? firstAvail.id : this.mediaItem.id;
    }
    return this.mediaItem.id;
  }

  renderHero() {
    const item = this.mediaItem;
    const isShow = item.type === "show" || (this.imdbId && this.onlineType === "show");

    // Ambient Backdrop
    const bgImg = document.getElementById('detail-bg-img');
    const rawBg = item.backdrop || item.poster;
    const backdropSrc = rawBg ? window.API.resolveThumbUrl(rawBg, 1280) : '';
    if (backdropSrc) {
      bgImg.src = backdropSrc;
      bgImg.classList.remove('opacity-0');
    }

    const displayYear = item.year || (item.release_date ? item.release_date.substring(0, 4) : '');

    // Text & Badges
    document.getElementById('detail-title').innerText = item.title;
    document.getElementById('detail-overview').innerText = item.overview || "High-bitrate cinema streaming directly from your local home network.";
    document.getElementById('detail-type-badge').innerText = item.source === "online"
      ? (isShow ? "Online Series" : "Online Stream")
      : (isShow ? "TV Series" : "4K Ultra HD");
    document.getElementById('detail-year-badge').innerText = displayYear || "2024";
    document.getElementById('detail-breadcrumbs').innerText = `${isShow ? "Series" : "Movies"}  ·  ${item.title}`;

    const runtimeBadge = document.getElementById('detail-runtime-badge');
    const runtimeSep = document.getElementById('detail-runtime-sep');
    if (item.runtime) {
      const mins = parseInt(item.runtime, 10);
      if (!isNaN(mins) && mins > 0) {
        const hrs = Math.floor(mins / 60);
        const remMins = mins % 60;
        runtimeBadge.innerText = hrs > 0 ? `${hrs}h ${remMins}m` : `${remMins}m`;
        runtimeBadge.classList.remove('hidden');
        if (runtimeSep) runtimeSep.classList.remove('hidden');
      } else {
        runtimeBadge.classList.add('hidden');
        if (runtimeSep) runtimeSep.classList.add('hidden');
      }
    } else {
      runtimeBadge.classList.add('hidden');
      if (runtimeSep) runtimeSep.classList.add('hidden');
    }

    // Rating
    const rawRating = item.rating ? String(item.rating).split('/')[0].trim() : "8.8";
    document.getElementById('detail-rating-badge').querySelector('span').innerText = !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : rawRating;

    // Genres
    document.getElementById('detail-genres-badge').innerText = item.genres ? item.genres.split(',').map(s => s.trim()).slice(0, 3).join(' · ') : "Action · Drama";

    // Watch Progress (watch_progress is in seconds, runtime in minutes)
    const progContainer = document.getElementById('detail-progress-container');
    const progBar = document.getElementById('detail-progress-bar');
    const progText = document.getElementById('detail-progress-text');
    const playBtnText = document.getElementById('detail-play-text');

    if (item.watch_progress && item.watch_progress > 0 && item.runtime) {
      const pct = Math.min(100, Math.round((item.watch_progress / (item.runtime * 60)) * 100));
      if (pct > 0) {
        progContainer.classList.remove('hidden');
        progBar.style.width = `${pct}%`;
        progText.innerText = `${pct}% watched`;
        playBtnText.innerText = "Resume Playback";
      } else {
        progContainer.classList.add('hidden');
        playBtnText.innerText = isShow ? "Play Episode 1" : "Play Fullscreen";
      }
    } else {
      progContainer.classList.add('hidden');
      playBtnText.innerText = isShow ? "Play Episode 1" : "Play Fullscreen";
    }

    // Primary Play Button Link
    const btnPlay = document.getElementById('detail-btn-play');
    if (item.source === "online") {
      btnPlay.href = `player.html?imdb=${encodeURIComponent(item.omdb_id || this.imdbId)}&type=${isShow ? 'show' : 'movie'}&title=${encodeURIComponent(item.title)}`;
    } else {
      btnPlay.href = `player.html?id=${item.id}&title=${encodeURIComponent(item.title)}`;
    }

    if (window.lucide) lucide.createIcons();

    // Favorite Button (PUT /api/toggle-favorite)
    const btnFav = document.getElementById('detail-btn-fav');
    if (item.source === "online") {
      btnFav.classList.add('hidden');
    } else {
      const favText = document.getElementById('detail-fav-text');

      const updateFavUi = (isFav, animate = false) => {
        // Re-query SVG after lucide.createIcons() replaced <i> with <svg>
        const favIcon = document.getElementById('detail-fav-icon');
        if (isFav) {
          btnFav.classList.remove('apple-glass');
          btnFav.style.background = 'rgba(244, 63, 94, 0.24)';
          btnFav.style.border = '1px solid rgba(251, 113, 133, 0.55)';
          if (favIcon) {
            favIcon.style.fill = '#f43f5e';
            favIcon.style.color = '#f43f5e';
          }
          favText.innerText = 'Liked';
        } else {
          btnFav.classList.add('apple-glass');
          btnFav.style.background = '';
          btnFav.style.border = '';
          if (favIcon) {
            favIcon.style.fill = 'none';
            favIcon.style.color = '#ffffff';
          }
          favText.innerText = 'Favorite';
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
            btnFav,
            { scale: 0.94 },
            { scale: 1, duration: 0.3, ease: 'power2.out' }
          );
        }
      };

      updateFavUi(Boolean(item.is_favorite), false);

      btnFav.onclick = async () => {
        const nextState = !Boolean(item.is_favorite);
        item.is_favorite = nextState ? 1 : 0;
        updateFavUi(nextState, true);
        try {
          await window.API.toggleFavorite(item.id, nextState);
        } catch (err) {
          console.error("Failed to toggle favorite:", err);
          // Revert on failure
          item.is_favorite = nextState ? 0 : 1;
          updateFavUi(!nextState, false);
        }
      };
    }
  }

  // ==========================================
  // MEDIA INFO API: Real Codecs & Stream Tier
  // ==========================================
  async loadMediaInfo(targetId) {
    try {
      const info = await window.API.getMediaInfo(targetId);
      if (!info || info.error) return;

      const codecRow = document.getElementById('detail-codec-row');
      const vBadge = document.getElementById('detail-video-codec');
      const aBadge = document.getElementById('detail-audio-codec');
      const tierBadge = document.getElementById('detail-quality-tag');

      if (info.videoCodec) vBadge.innerText = info.videoCodec.toUpperCase();
      if (info.audioCodec) aBadge.innerText = info.audioCodec.toUpperCase();

      const tierMap = {
        direct: 'DIRECT PLAY',
        remux: 'DIRECT REMUX',
        transcode: 'TRANSCODE STREAM'
      };
      tierBadge.innerText = tierMap[info.streamingTier] || (info.container ? info.container.toUpperCase() : 'STREAM');

      codecRow.classList.remove('hidden');
    } catch {
      // Keep codec row hidden if probe fails
    }
  }

  // ==========================================
  // AUTO TRAILER INLINE (/api/stream?id=...)
  // ==========================================
  setupAutoTrailer(targetId) {
    if (!this.config.enableAutoTrailerBg) return;
    const videoEl = document.getElementById('detail-trailer-video');
    const bgImg = document.getElementById('detail-bg-img');
    const btnTrailer = document.getElementById('detail-btn-trailer');
    const txtTrailer = document.getElementById('detail-trailer-text');
    if (!videoEl || !bgImg || !btnTrailer) return;

    const streamUrl = window.API.getStreamUrl(targetId);
    const startSec = this.mediaItem.runtime ? Math.floor((this.mediaItem.runtime * 60) * 0.25) : 120;
    const trailerSrc = `${streamUrl}#t=${startSec}`;

    btnTrailer.classList.remove('hidden');

    const fadeToVideo = () => {
      if (this.isTrailerHidden || window.scrollY > 220) return;
      videoEl.classList.remove('opacity-0');
      videoEl.classList.add('opacity-100');
      bgImg.classList.remove('opacity-100');
      bgImg.classList.add('opacity-0');
    };

    const startVideo = () => {
      if (this.isTrailerHidden || window.scrollY > 220) return;
      if (!videoEl.dataset.loadedSrc) {
        videoEl.src = trailerSrc;
        videoEl.dataset.loadedSrc = '1';
      }
      videoEl.onplaying = fadeToVideo;
      videoEl.play()
        .then(() => {
          if (videoEl.readyState >= 2) fadeToVideo();
        })
        .catch(() => {
          stopVideo();
        });
      txtTrailer.innerText = "Backdrop View";
    };

    const stopVideo = () => {
      videoEl.pause();
      videoEl.classList.remove('opacity-100');
      videoEl.classList.add('opacity-0');
      bgImg.classList.remove('opacity-0');
      bgImg.classList.add('opacity-100');
      txtTrailer.innerText = "Play Preview";
    };

    // Delay muted preview by 1.5s so initial page open & D-pad navigation are instantaneous
    this.trailerTimer = setTimeout(() => {
      if (!this.isTrailerHidden && window.scrollY <= 220) startVideo();
    }, 1500);

    // Pause background video when scrolled down to Episodes/Related to free TV hardware decoder
    let scrollTick = false;
    window.addEventListener('scroll', () => {
      if (scrollTick) return;
      scrollTick = true;
      requestAnimationFrame(() => {
        scrollTick = false;
        if (this.isTrailerHidden) return;
        if (window.scrollY > 220) {
          if (!videoEl.paused) videoEl.pause();
        } else if (videoEl.dataset.loadedSrc && videoEl.paused) {
          videoEl.play().catch(() => {});
        }
      });
    }, { passive: true });

    // Release hardware decoder when leaving detail page
    window.addEventListener('pagehide', () => {
      if (this.trailerTimer) clearTimeout(this.trailerTimer);
      videoEl.pause();
      videoEl.removeAttribute('src');
      videoEl.load();
    });

    btnTrailer.onclick = () => {
      this.isTrailerHidden = !this.isTrailerHidden;
      if (this.isTrailerHidden) {
        stopVideo();
      } else {
        startVideo();
      }
    };
  }

  // ==========================================
  // SERIES LOGIC: Seasons Tabs & Episode Cards
  // ==========================================
  async setupSeriesView() {
    const item = this.mediaItem;
    const seriesSection = document.getElementById('series-section');
    seriesSection.classList.remove('hidden');

    const isOnline = item.source === "online" || Boolean(this.imdbId);

    if (isOnline) {
      // Fetch TVMaze episodes via /api/shows/:imdb/episodes
      const imdb = item.omdb_id || this.imdbId;
      try {
        const epData = await window.API.getShowEpisodes(imdb);
        this.tvmazeEpisodes = Array.isArray(epData) ? epData : [];
      } catch {
        this.tvmazeEpisodes = [];
      }

      document.getElementById('series-total-count').innerText = `${this.tvmazeEpisodes.length} Episodes Total`;
      const seasons = [...new Set(this.tvmazeEpisodes.map(e => e.season).filter(Boolean))].sort((a, b) => a - b);
      this.selectedSeason = seasons[0] || 1;

      if (this.tvmazeEpisodes.length > 0) {
        const firstEp = this.tvmazeEpisodes[0];
        const btnPlay = document.getElementById('detail-btn-play');
        btnPlay.href = `player.html?imdb=${encodeURIComponent(imdb)}&type=show&s=${firstEp.season}&e=${firstEp.number}&title=${encodeURIComponent(item.title)}`;
        document.getElementById('detail-play-text').innerText = `Watch S${firstEp.season}:E${firstEp.number}`;
      }

      this.renderSeasonTabs(seasons, true);
      this.renderEpisodesForSeason(this.selectedSeason, true);
      return;
    }

    // Local Series
    const normTitle = item.title.trim().toLowerCase();
    this.seriesEpisodes = this.allMedia
      .filter(m => m.type === "show" && m.title.trim().toLowerCase() === normTitle)
      .sort((a, b) => (a.season - b.season) || (a.episode_start - b.episode_start));

    document.getElementById('series-total-count').innerText = `${this.seriesEpisodes.length} Episodes Total`;

    const seasons = [...new Set(this.seriesEpisodes.map(e => e.season || 1))].sort((a, b) => a - b);
    this.selectedSeason = seasons.includes(item.season || 1) ? (item.season || 1) : (seasons[0] || 1);

    const inProgressEp = this.seriesEpisodes.find(e => (e.watch_progress || 0) > 0 && !e.is_watched && e.available);
    const firstEp = inProgressEp || this.seriesEpisodes.find(e => (e.season || 1) === this.selectedSeason) || this.seriesEpisodes[0];
    if (firstEp) {
      const btnPlay = document.getElementById('detail-btn-play');
      btnPlay.href = `player.html?id=${firstEp.id}&title=${encodeURIComponent(firstEp.filename || firstEp.title)}`;
      document.getElementById('detail-play-text').innerText = inProgressEp
        ? `Resume S${inProgressEp.season || 1}:E${inProgressEp.episode_start || 1}`
        : `Play S${firstEp.season || 1}:E${firstEp.episode_start || 1}`;
    }

    this.renderSeasonTabs(seasons, false);
    this.renderEpisodesForSeason(this.selectedSeason, false);
  }

  renderSeasonTabs(seasons, isOnline) {
    const seasonTabs = document.getElementById('season-tabs-container');
    seasonTabs.innerHTML = '';

    seasons.forEach(s => {
      const tab = document.createElement('button');
      tab.className = `season-tab focusable px-5 py-2 rounded-full text-xs font-semibold transition-all shrink-0 ${
        s === this.selectedSeason
          ? 'bg-white text-black shadow-md'
          : 'apple-glass text-white/85 hover:text-white'
      }`;
      tab.innerText = `Season ${s}`;
      tab.onclick = () => {
        this.selectedSeason = s;
        this.selectedEpisodePage = 0;
        seasonTabs.querySelectorAll('.season-tab').forEach(t => {
          t.className = 'season-tab focusable px-5 py-2 rounded-full text-xs font-semibold transition-all shrink-0 apple-glass text-white/85 hover:text-white';
        });
        tab.className = 'season-tab focusable px-5 py-2 rounded-full text-xs font-semibold transition-all shrink-0 bg-white text-black shadow-md';
        this.renderEpisodesForSeason(s, isOnline);
        window.nav.scan();
      };
      seasonTabs.appendChild(tab);
    });
  }

  renderEpisodeRangePills(totalCount, pageSize, seasonNum, isOnline) {
    const rangeContainer = document.getElementById('episode-range-container');
    if (!rangeContainer) return;
    rangeContainer.innerHTML = '';

    const totalPages = Math.ceil(totalCount / pageSize);
    if (totalPages <= 1) {
      rangeContainer.classList.add('hidden');
      return;
    }

    rangeContainer.classList.remove('hidden');
    for (let p = 0; p < totalPages; p++) {
      const startNum = p * pageSize + 1;
      const endNum = Math.min(totalCount, (p + 1) * pageSize);
      const pill = document.createElement('button');
      const active = p === (this.selectedEpisodePage || 0);
      pill.className = `focusable px-4 py-1.5 rounded-full text-[11px] font-semibold shrink-0 transition-all ${
        active ? 'bg-white text-black shadow' : 'apple-glass text-white/80 hover:text-white'
      }`;
      pill.innerText = `Ep ${startNum}–${endNum}`;
      pill.onclick = () => {
        this.selectedEpisodePage = p;
        this.renderEpisodesForSeason(seasonNum, isOnline);
        window.nav.scan();
      };
      rangeContainer.appendChild(pill);
    }
  }

  renderEpisodesForSeason(seasonNum, isOnline) {
    const epContainer = document.getElementById('episodes-container');
    epContainer.innerHTML = '';
    const PAGE_SIZE = 16;
    const page = this.selectedEpisodePage || 0;

    if (isOnline) {
      const imdb = this.mediaItem.omdb_id || this.imdbId;
      const allEpisodes = this.tvmazeEpisodes
        .filter(e => e.season === seasonNum)
        .sort((a, b) => (a.number || 0) - (b.number || 0));

      this.renderEpisodeRangePills(allEpisodes.length, PAGE_SIZE, seasonNum, true);
      const episodes = allEpisodes.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

      episodes.forEach(ep => {
        const card = document.createElement('a');
        card.href = `player.html?imdb=${encodeURIComponent(imdb)}&type=show&s=${ep.season}&e=${ep.number}&title=${encodeURIComponent(ep.name || this.mediaItem.title)}`;
        card.className = "focusable group flex flex-col rounded-2xl apple-card overflow-hidden transition-all duration-200";

        const thumbSrc = ep.image?.original || ep.image?.medium || (this.mediaItem.backdrop ? window.API.resolveUrl(this.mediaItem.backdrop) : '');
        const cleanSummary = ep.summary ? ep.summary.replace(/<[^>]*>?/gm, '') : 'Stream this episode online.';

        card.innerHTML = `
          <div class="relative w-full aspect-video bg-black/30 overflow-hidden">
            <img src="${thumbSrc}" alt="${ep.name || ''}" class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
            <div class="absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-transparent"></div>
            <div class="absolute top-2.5 left-2.5 px-2.5 py-0.5 rounded-full bg-black/45 backdrop-blur-md text-[11px] font-semibold text-white/95">
              E${ep.number || 1}
            </div>
            <div class="absolute bottom-2.5 right-2.5 w-8 h-8 rounded-full bg-white/25 backdrop-blur-md flex items-center justify-center text-white group-hover:bg-white group-hover:text-black transition-all">
              <i data-lucide="play" class="w-3.5 h-3.5 fill-current ml-0.5"></i>
            </div>
          </div>
          <div class="p-4 flex flex-col gap-1">
            <div class="flex items-center justify-between gap-2">
              <h4 class="font-semibold text-sm text-white truncate">${ep.number}. ${ep.name || `Episode ${ep.number}`}</h4>
              <span class="text-[11px] font-medium text-white/55 shrink-0">${ep.runtime ? ep.runtime + 'm' : '45m'}</span>
            </div>
            <p class="text-xs text-white/65 line-clamp-2 leading-relaxed">${cleanSummary}</p>
          </div>
        `;
        epContainer.appendChild(card);
      });

      if (window.lucide) lucide.createIcons();
      return;
    }

    // Local Episodes (paginated in slices of 16 for 100+ episode seasons)
    const allEpisodes = this.seriesEpisodes.filter(e => (e.season || 1) === seasonNum);
    this.renderEpisodeRangePills(allEpisodes.length, PAGE_SIZE, seasonNum, false);
    const episodes = allEpisodes.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

    episodes.forEach(ep => {
      const card = document.createElement('a');
      card.href = `player.html?id=${ep.id}&title=${encodeURIComponent(ep.filename || ep.title)}`;
      card.className = "focusable group flex flex-col rounded-2xl apple-card overflow-hidden transition-all duration-200";
      if (ep.available) {
        card.dataset.previewMediaId = ep.id;
        card.dataset.previewRuntime = ep.runtime || '';
        card.dataset.previewExactDuration = ep.exactDuration || '';
      }

      let epTitle = `Episode ${ep.episode_start || 1}`;
      if (ep.filename) {
        let name = ep.filename.replace(/\.[^/.]+$/, '');
        name = name.replace(/S\d+E\d+/i, '').replace(/1080p|720p|2160p|WEB-DL|BluRay|x264|x265|DTS|HBO|NF/gi, '').replace(/\./g, ' ').trim();
        if (name.length > 2) epTitle = name;
      }

      const fallbackBackdrop = ep.backdrop ? window.API.resolveUrl(ep.backdrop) : (this.mediaItem.backdrop ? window.API.resolveUrl(this.mediaItem.backdrop) : '');
      const epProgress = (ep.watch_progress && ep.runtime)
        ? Math.min(100, Math.round((ep.watch_progress / (ep.runtime * 60)) * 100))
        : 0;

      card.innerHTML = `
        <div class="relative w-full aspect-video bg-black/30 overflow-hidden">
          <img id="ep-thumb-${ep.id}" src="${fallbackBackdrop}" alt="${epTitle}" class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
          <video id="ep-preview-${ep.id}" muted playsinline class="hidden absolute inset-0 w-full h-full object-cover z-10 pointer-events-none opacity-0 transition-opacity duration-300"></video>
          <div class="absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-transparent z-20 pointer-events-none"></div>
          
          <div class="absolute top-2.5 left-2.5 px-2.5 py-0.5 rounded-full bg-black/45 backdrop-blur-md text-[11px] font-semibold text-white/95 z-20">
            Episode ${ep.episode_start || 1}
          </div>

          <div class="absolute bottom-2.5 right-2.5 w-8 h-8 rounded-full bg-white/25 backdrop-blur-md flex items-center justify-center text-white group-hover:bg-white group-hover:text-black transition-all z-20">
            <i data-lucide="play" class="w-3.5 h-3.5 fill-current ml-0.5"></i>
          </div>

          ${epProgress > 0 ? `
            <div class="absolute bottom-0 inset-x-0 h-1 bg-white/25 z-20">
              <div class="h-full bg-white" style="width: ${epProgress}%"></div>
            </div>
          ` : ''}
        </div>

        <div class="p-4 flex flex-col gap-1">
          <div class="flex items-center justify-between gap-2">
            <h4 class="font-semibold text-sm text-white truncate">${epTitle}</h4>
            <span class="text-[11px] font-medium text-white/55 shrink-0">${ep.runtime ? ep.runtime + 'm' : '45m'}</span>
          </div>
          <p class="text-xs text-white/65 line-clamp-2 leading-relaxed">
            ${ep.overview || 'Stream this high-definition episode directly from your local home network.'}
          </p>
        </div>
      `;

      // Also trigger preview on pointer hover (Magic Remote / mouse)
      if (ep.available) {
        card.addEventListener('mouseenter', () => this.scheduleEpisodePreview(card));
        card.addEventListener('mouseleave', () => this.stopActiveEpisodePreview());
      }

      epContainer.appendChild(card);

      // Lazily fetch real extracted episode frame via /api/episode-thumbnail?id=...
      if (ep.available) {
        window.API.getEpisodeThumbnail(ep.id)
          .then(data => {
            if (data && data.thumbnail) {
              const imgEl = document.getElementById(`ep-thumb-${ep.id}`);
              if (imgEl) imgEl.src = window.API.resolveThumbUrl(data.thumbnail, 420);
            }
          })
          .catch(() => {});
      }
    });

    if (window.lucide) lucide.createIcons();
  }

  // ==========================================
  // EPISODE FOCUS PREVIEW (HoverPreview parity)
  // ==========================================
  setupFocusPreviewListener() {
    if (!window.nav || typeof window.nav.onFocusChange !== 'function') return;
    window.nav.onFocusChange((target) => {
      this.stopActiveEpisodePreview();
      if (target && target.dataset && target.dataset.previewMediaId) {
        this.scheduleEpisodePreview(target);
      }
    });
  }

  scheduleEpisodePreview(card) {
    this.stopActiveEpisodePreview();
    const mediaId = card.dataset.previewMediaId;
    if (!mediaId) return;

    const clipDuration = 15;
    const runtime = parseFloat(card.dataset.previewRuntime || '0');
    const exactDuration = parseFloat(card.dataset.previewExactDuration || '0');
    const totalSeconds = exactDuration || (runtime ? runtime * 60 : 0) || 1440;
    const startAt = totalSeconds > 0 ? Math.max(0, (totalSeconds / 3) - 1) : 600;

    // 500ms delay (matches HoverPreview.tsx) so fast D-pad swipes don't spam streams
    this.previewTimer = setTimeout(() => {
      // Pause background trailer so TV only runs one hardware video decoder at a time
      const bgTrailer = document.getElementById('detail-trailer-video');
      if (bgTrailer && !bgTrailer.paused) bgTrailer.pause();

      const video = document.getElementById(`ep-preview-${mediaId}`);
      if (!video) return;

      if (!video.dataset.loadedSrc) {
        video.src = `${window.API.getStreamUrl(mediaId)}#t=${Math.floor(startAt)}`;
        video.dataset.loadedSrc = '1';
      }

      const handleTimeUpdate = () => {
        if (video.currentTime >= startAt + clipDuration) {
          video.currentTime = startAt;
        }
      };
      video._timeUpdateHandler = handleTimeUpdate;
      video.addEventListener('timeupdate', handleTimeUpdate);

      video.classList.remove('hidden');
      video.play()
        .then(() => {
          video.classList.remove('opacity-0');
          video.classList.add('opacity-100');
        })
        .catch(() => {
          video.classList.add('hidden');
        });

      this.activePreview = video;
    }, 900);
  }

  stopActiveEpisodePreview() {
    if (this.previewTimer) {
      clearTimeout(this.previewTimer);
      this.previewTimer = null;
    }
    if (this.activePreview) {
      const video = this.activePreview;
      if (video._timeUpdateHandler) {
        video.removeEventListener('timeupdate', video._timeUpdateHandler);
        video._timeUpdateHandler = null;
      }
      video.pause();
      video.removeAttribute('src');
      video.dataset.loadedSrc = '';
      video.load();
      video.classList.remove('opacity-100');
      video.classList.add('opacity-0');
      video.classList.add('hidden');
      this.activePreview = null;
    }
  }

  // ==========================================
  // MOVIE LOGIC: "More Like This" Recommendations
  // ==========================================
  setupMovieView() {
    const item = this.mediaItem;
    const relatedSection = document.getElementById('movie-related-section');
    relatedSection.classList.remove('hidden');

    const container = document.getElementById('movie-related-container');
    container.innerHTML = '';

    const itemGenres = (item.genres || '').toLowerCase().split(',').map(s => s.trim());
    const otherMovies = this.allMedia
      .filter(m => m.type === "movie" && String(m.id) !== String(item.id))
      .map(m => {
        const mGenres = (m.genres || '').toLowerCase().split(',').map(s => s.trim());
        const matchCount = mGenres.filter(g => itemGenres.includes(g)).length;
        return { item: m, score: matchCount };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(entry => entry.item);

    if (otherMovies.length === 0) {
      relatedSection.classList.add('hidden');
      return;
    }

    otherMovies.forEach(m => {
      const card = document.createElement('a');
      card.href = `detail.html?id=${m.id}`;
      card.className = "focusable group relative shrink-0 w-44 sm:w-52 aspect-[2/3] rounded-2xl overflow-hidden apple-card transition-all duration-200";

      const posterSrc = m.poster ? window.API.resolveUrl(m.poster) : (m.backdrop ? window.API.resolveUrl(m.backdrop) : '');

      card.innerHTML = `
        <img src="${posterSrc}" alt="${m.title}" class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
        <div class="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent"></div>
        <div class="absolute bottom-3.5 left-3.5 right-3.5 flex flex-col gap-0.5">
          <span class="text-xs font-semibold text-white truncate">${m.title}</span>
          <div class="flex items-center justify-between text-[11px] font-medium text-white/70">
            <span>${m.year || '2024'}</span>
            <span class="text-amber-300 font-semibold">${m.rating ? m.rating.split('/')[0] : '8.5'}★</span>
          </div>
        </div>
      `;

      container.appendChild(card);
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.detailApp = new DetailView();
});
