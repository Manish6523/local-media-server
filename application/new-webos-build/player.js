// VidLock Apple TV+ / LG webOS Cinema Player Controller
class PlayerView {
  constructor() {
    this.params = new URLSearchParams(window.location.search);
    this.mediaId = this.params.get('id');
    this.mediaTitle = this.params.get('title') || 'Now Playing';

    this.mediaItem = null;
    this.seriesEpisodes = [];
    this.epMenuSeason = 1;
    this.nextEpisode = null;
    this.upNextDismissed = false;
    this.osdTimer = null;
    this.toastTimer = null;
    this.osdVisible = true;
    this.lastSavedSec = 0;

    this.availableAudioTracks = [];
    this.availableSubtitles = [];
    this.onlineSubResults = null;
    this.onlineSubLoading = false;
    this.currentAudioIndex = 0;
    this.currentSubIndex = -1;
    this.parsedCues = [];
    this.subOffsetSec = 0;
    this.subSize = localStorage.getItem('vidlock_sub_size') || 'medium';
    this.subFont = localStorage.getItem('vidlock_sub_font') || 'sans';
    this.subColor = localStorage.getItem('vidlock_sub_color') || 'white';
    this.subBg = localStorage.getItem('vidlock_sub_bg') || 'pill';
    this.subOpacity = parseInt(localStorage.getItem('vidlock_sub_opacity') || '75', 10);
    this.subEdge = localStorage.getItem('vidlock_sub_edge') || 'shadow';
    this.subPos = localStorage.getItem('vidlock_sub_pos') || 'bottom';

    this.videoFit = localStorage.getItem('vidlock_video_fit') || 'fit';
    this.pictureMode = localStorage.getItem('vidlock_picture_mode') || 'standard';
    this.autoNext = localStorage.getItem('vidlock_auto_next') !== 'false';
    this.speeds = [0.75, 1, 1.25, 1.5, 2];
    this.speedIndex = 1;
    this.activeMenuType = null;
    this.subMenuTab = 'tracks'; // 'tracks' | 'style'
    this.menuAnchorBtn = null;
    this.hlsInstance = null;
    this.hlsMode = false;
    this.hlsOffsetSec = 0;
    this.totalDurationSec = 0;
    this.forceHls = false;
    this.pendingSeekSec = null; // Target of a transcode restart that is not playing yet
    this.seekTimer = null;
    this.streamGeneration = 0; // Bumped to abandon stream starts that have been superseded
    this.isLeaving = false;
    this.cueRafId = null;

    this.init();
  }

  async init() {
    if (window.lucide) lucide.createIcons();
    if (!this.mediaId) {
      window.location.href = 'index.html';
      return;
    }

    const video = document.getElementById('tv-video');
    video.muted = false;
    video.volume = 1;
    document.getElementById('player-title').innerText = this.mediaTitle;

    this.initControls();
    this.initRemoteHandlers();
    this.triggerOSD();

    window.nav.scan();
    window.nav.focusElement(document.getElementById('player-btn-playpause'));

    this.applySubtitleStyle();
    this.applyVideoStyle();
    this.loadAudioAndSubtitles();
    await this.startPlayback();
  }

  /**
   * Starts the stream once both the saved position and the codec info are known, so the file is
   * opened a single time: directly, or through HLS when the TV cannot decode it.
   */
  async startPlayback() {
    document.getElementById('player-buffering').classList.remove('hidden');
    const [list, info] = await Promise.all([
      window.API.getMedia().catch(() => []),
      window.API.getMediaInfo(this.mediaId).catch(() => null)
    ]);
    if (this.isLeaving) return;
    this.applyMetadata(list);

    if (this.mediaItem && !this.mediaItem.available) {
      document.getElementById('player-buffering').classList.add('hidden');
      this.showToast('Media file is offline or unavailable');
      return;
    }

    const video = document.getElementById('tv-video');
    const item = this.mediaItem;
    const savedPos = item && !item.is_watched && item.watch_progress > 15 ? item.watch_progress : 0;
    const isNearEnd = duration => duration && savedPos >= duration * 0.92;
    const announceResume = () => this.showToast(`Resumed from ${this.formatTime(savedPos)}`);

    if (this.applyStreamInfo(info)) {
      this.forceHls = true;
      const startAt = savedPos && !isNearEnd(this.totalDurationSec) ? Math.floor(savedPos) : 0;
      if (startAt) announceResume();
      await this.startHlsStream(0, startAt, false);
      return;
    }

    if (savedPos) {
      video.addEventListener('loadedmetadata', () => {
        if (this.hlsMode || isNearEnd(video.duration)) return;
        video.currentTime = savedPos;
        announceResume();
      }, { once: true });
    }
    video.src = window.API.getStreamUrl(this.mediaId);
    video.play().catch(() => {});
  }

  episodeUrl(ep) {
    return `player.html?id=${ep.id}&title=${encodeURIComponent(ep.filename || ep.title)}`;
  }

  applyMetadata(list) {
    this.mediaItem = list.find(m => String(m.id) === String(this.mediaId)) || null;
    if (!this.mediaItem) return;

    document.getElementById('player-title').innerText = this.mediaItem.title;
    if (this.mediaItem.runtime) {
      this.totalDurationSec = this.mediaItem.runtime * 60;
    }
    const subEl = document.getElementById('player-subtitle');

    if (this.mediaItem.type !== 'show') {
      subEl.innerText = this.mediaItem.year ? `${this.mediaItem.year} · Movie` : 'Movie';
      return;
    }

    subEl.innerText = `Season ${this.mediaItem.season || 1} · Episode ${this.mediaItem.episode_start || 1}`;
    this.epMenuSeason = this.mediaItem.season || 1;
    // Find all episodes & next episode
    const eps = window.UI.episodesOf(this.mediaItem, list).filter(e => e.available);
    this.seriesEpisodes = eps;

    if (eps.length > 1) {
      document.getElementById('player-btn-episodes').classList.remove('hidden');
    }

    const curIdx = eps.findIndex(e => String(e.id) === String(this.mediaItem.id));
    if (curIdx === -1 || curIdx + 1 >= eps.length) return;

    this.nextEpisode = eps[curIdx + 1];
    const linkToNext = link => {
      link.href = this.episodeUrl(this.nextEpisode);
      link.onclick = e => {
        e.preventDefault();
        this.goToEpisode(this.nextEpisode);
      };
    };
    const nextBtn = document.getElementById('player-btn-next-ep');
    linkToNext(nextBtn);
    document.getElementById('player-next-ep-label').innerText = `Next: S${this.nextEpisode.season || 1}:E${this.nextEpisode.episode_start || 1}`;
    nextBtn.classList.remove('hidden');

    // Wire Up Next Countdown Card
    linkToNext(document.getElementById('player-upnext-play'));
    document.getElementById('player-upnext-title').innerText = this.nextEpisode.title;
    document.getElementById('player-upnext-meta').innerText = `Season ${this.nextEpisode.season || 1} · Episode ${this.nextEpisode.episode_start || 1}`;
    const upThumb = document.getElementById('player-upnext-thumb');
    const fallbackThumb = this.nextEpisode.backdrop || this.mediaItem.backdrop;
    if (fallbackThumb) upThumb.src = window.API.resolveUrl(fallbackThumb);
    window.API.getEpisodeThumbnail(this.nextEpisode.id)
      .then(data => {
        if (data && data.thumbnail) upThumb.src = window.API.resolveUrl(data.thumbnail);
      })
      .catch(() => {});
    window.nav.scan();
  }

  /** Shows the stream tier badge and returns true when the file has to be played through HLS. */
  applyStreamInfo(info) {
    if (!info) return false;
    const audioCodec = (info.audioCodec || '').toLowerCase();
    // Direct Play cannot decode EAC3/AC3/DTS/TrueHD in Chromium/webOS
    const unsupportedAudio = ['eac3', 'ac3', 'dts', 'dts-hd', 'truehd'].indexOf(audioCodec) !== -1;

    const tierMap = {
      direct: 'DIRECT PLAY',
      remux: 'DIRECT REMUX',
      transcode: 'TRANSCODE'
    };
    document.getElementById('player-tier-badge').innerText = unsupportedAudio
      ? `HLS (${audioCodec.toUpperCase()}→AAC)`
      : (tierMap[info.streamingTier] || 'STREAM');

    return unsupportedAudio || info.streamingTier === 'transcode';
  }

  /** Saves progress, then moves to another page. */
  async leave(navigate) {
    if (this.isLeaving) return;
    const saved = this.flushProgress();
    this.isLeaving = true;
    this.streamGeneration++;
    clearTimeout(this.seekTimer);
    document.getElementById('tv-video').pause();
    // Don't let a slow server trap the viewer in the player
    await Promise.race([saved, new Promise(resolve => setTimeout(resolve, 1500))]);
    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }
    navigate();
  }

  /** Replaces this history entry, so Back always leaves the player rather than the previous episode. */
  goToEpisode(ep) {
    this.leave(() => window.location.replace(this.episodeUrl(ep)));
  }

  async loadAudioAndSubtitles() {
    const video = document.getElementById('tv-video');

    window.API.getAudioTracks(this.mediaId).then(tracks => {
      this.availableAudioTracks = Array.isArray(tracks) ? tracks : [];
      const label = document.getElementById('player-audio-label');
      if (this.availableAudioTracks.length > 0 && label) {
        label.innerText = this.availableAudioTracks[0].label || 'Default';
      }
    }).catch(() => {});

    window.API.getSubtitles(this.mediaId).then(subs => {
      this.availableSubtitles = Array.isArray(subs) ? subs : [];
      const label = document.getElementById('player-subs-label');
      if (label) {
        label.innerText = this.availableSubtitles.length > 0 ? 'Subtitles: Off' : 'No Subtitles';
      }
    }).catch(() => {});
  }

  initControls() {
    const video = document.getElementById('tv-video');
    const bufferingEl = document.getElementById('player-buffering');
    const btnBack = document.getElementById('player-btn-back');
    const btnPlayPause = document.getElementById('player-btn-playpause');
    const btnRewind = document.getElementById('player-btn-rewind');
    const btnForward = document.getElementById('player-btn-forward');
    const btnAudio = document.getElementById('player-btn-audio');
    const btnSubs = document.getElementById('player-btn-subs');
    const btnSpeed = document.getElementById('player-btn-speed');
    const btnVideo = document.getElementById('player-btn-video');
    const btnEpisodes = document.getElementById('player-btn-episodes');
    const btnUpNextCancel = document.getElementById('player-upnext-cancel');
    const scrubberTrack = document.getElementById('player-scrubber-track');

    this.goBackToDetail = () => {
      this.leave(() => window.nav.goBack(`detail.html?id=${encodeURIComponent(this.mediaId)}`));
    };

    window.onTVBack = () => {
      if (this.activeMenuType) {
        this.closeTrackMenu();
        return;
      }
      this.goBackToDetail();
    };

    if (btnBack) {
      btnBack.onclick = this.goBackToDetail;
    }

    const togglePlay = () => {
      if (video.paused) {
        video.play().catch(() => {});
        this.showToast('Playing');
      } else {
        video.pause();
        this.flushProgress();
        this.showToast('Paused');
      }
      this.syncPlayPauseIcon();
      this.triggerOSD();
    };

    if (btnPlayPause) btnPlayPause.onclick = togglePlay;
    video.onclick = togglePlay;
    video.onplay = () => { this.syncPlayPauseIcon(); bufferingEl.classList.add('hidden'); this.startCueLoop(); };
    video.onpause = () => { this.syncPlayPauseIcon(); this.stopCueLoop(); };
    video.onwaiting = () => bufferingEl.classList.remove('hidden');
    video.onplaying = () => { bufferingEl.classList.add('hidden'); this.startCueLoop(); };
    video.onseeked = () => bufferingEl.classList.add('hidden');
    video.onerror = () => {
      bufferingEl.classList.add('hidden');
      this.showToast('Playback failed (file offline or stream error)');
    };

    if (btnRewind) {
      btnRewind.onclick = () => this.seekBy(-10);
    }
    if (btnForward) {
      btnForward.onclick = () => this.seekBy(10);
    }

    if (scrubberTrack) {
      scrubberTrack.onclick = (e) => {
        const dur = this.totalDurationSec || video.duration || 0;
        if (!dur) return;
        const rect = scrubberTrack.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        this.seekTo(ratio * dur);
      };
    }

    const menuClose = document.getElementById('player-menu-close');
    if (menuClose) menuClose.onclick = () => this.closeTrackMenu();

    if (btnAudio) {
      btnAudio.onclick = () => {
        if (this.activeMenuType === 'audio') {
          this.closeTrackMenu();
        } else {
          this.openTrackMenu('audio', btnAudio);
        }
      };
    }

    if (btnSubs) {
      btnSubs.onclick = () => {
        if (this.activeMenuType === 'subs') {
          this.closeTrackMenu();
        } else {
          this.openTrackMenu('subs', btnSubs);
        }
      };
    }

    if (btnSpeed) {
      btnSpeed.onclick = () => {
        if (this.activeMenuType === 'speed') {
          this.closeTrackMenu();
        } else {
          this.openTrackMenu('speed', btnSpeed);
        }
      };
    }

    if (btnVideo) {
      btnVideo.onclick = () => {
        if (this.activeMenuType === 'video') {
          this.closeTrackMenu();
        } else {
          this.openTrackMenu('video', btnVideo);
        }
      };
    }

    if (btnEpisodes) {
      btnEpisodes.onclick = () => {
        if (this.activeMenuType === 'episodes') {
          this.closeTrackMenu();
        } else {
          this.openTrackMenu('episodes', btnEpisodes);
        }
      };
    }

    if (btnUpNextCancel) {
      btnUpNextCancel.onclick = () => {
        this.upNextDismissed = true;
        document.getElementById('player-upnext-card').classList.add('hidden');
        window.nav.scan();
        const playBtn = document.getElementById('player-btn-playpause');
        const idx = playBtn ? window.nav.elements.indexOf(playBtn) : -1;
        if (idx !== -1) window.nav.focus(idx);
      };
    }

    video.ontimeupdate = () => {
      // For direct play: use video.duration directly
      if (!this.hlsMode && video.duration && isFinite(video.duration)) {
        this.totalDurationSec = video.duration;
      }
      // For HLS: duration may be NaN/Infinity on live window — use seekable range end as fallback
      const seekableEnd = (video.seekable && video.seekable.length > 0)
        ? video.seekable.end(video.seekable.length - 1)
        : 0;
      const cur = this.hlsOffsetSec + video.currentTime;
      const hlsEnd = this.hlsInstance
        ? (video.duration && isFinite(video.duration)
            ? this.hlsOffsetSec + video.duration
            : this.hlsOffsetSec + seekableEnd)
        : 0;
      const dur = Math.max(this.totalDurationSec || 0, hlsEnd, cur);
      if (!dur) return;
      const pct = Math.min(100, (cur / dur) * 100);

      document.getElementById('player-progress-bar').style.width = `${pct}%`;
      document.getElementById('player-cur-time').innerText = this.formatTime(cur);
      document.getElementById('player-dur-time').innerText = `-${this.formatTime(Math.max(0, dur - cur))}`;

      if (video.buffered.length > 0) {
        const bufEnd = this.hlsOffsetSec + video.buffered.end(video.buffered.length - 1);
        document.getElementById('player-buffer-bar').style.width = `${Math.min(100, (bufEnd / dur) * 100)}%`;
      }

      // Show Up Next Countdown Card during last 20 seconds of a TV series episode
      const upNextCard = document.getElementById('player-upnext-card');
      const upNextCountdown = document.getElementById('player-upnext-countdown');
      const upNextProgress = document.getElementById('player-upnext-progress');
      const rem = dur - cur;
      const shouldShowUpNext = Boolean(
        upNextCard && this.nextEpisode && this.autoNext && !this.upNextDismissed && !this.activeMenuType && rem > 0 && rem <= 20
      );
      if (upNextCard) {
        const wasHidden = upNextCard.classList.contains('hidden');
        if (shouldShowUpNext) {
          if (upNextCountdown) upNextCountdown.innerText = `in ${Math.ceil(rem)}s`;
          if (upNextProgress) upNextProgress.style.width = `${Math.min(100, Math.max(0, ((20 - rem) / 20) * 100))}%`;
          if (wasHidden) {
            upNextCard.classList.remove('hidden');
            window.nav.scan();
            const playNowBtn = document.getElementById('player-upnext-play');
            const idx = playNowBtn ? window.nav.elements.indexOf(playNowBtn) : -1;
            if (idx !== -1) window.nav.focus(idx);
          }
        } else if (!wasHidden) {
          upNextCard.classList.add('hidden');
          window.nav.scan();
        }
      }

      // Render active WebVTT subtitle cue
      this.renderActiveSubtitleCue(cur);

      const sec = Math.floor(cur);
      if (!this.isLeaving && this.pendingSeekSec === null && sec > 5 && Math.abs(sec - this.lastSavedSec) >= 10) {
        this.lastSavedSec = sec;
        window.API.saveProgress(this.mediaId, sec, Math.floor(dur));
      }
    };

    video.onended = () => {
      this.flushProgress();
      if (this.nextEpisode && this.autoNext && !this.upNextDismissed) {
        this.showToast(`Starting ${this.nextEpisode.title} S${this.nextEpisode.season || 1}:E${this.nextEpisode.episode_start || 1}...`);
        setTimeout(() => {
          if (!this.upNextDismissed) this.goToEpisode(this.nextEpisode);
        }, 2500);
      } else {
        this.triggerOSD();
      }
    };

    // leave() has already saved; this covers the app being closed or reloaded
    window.addEventListener('pagehide', () => {
      if (!this.isLeaving) this.flushProgress(true);
    });
  }

  initRemoteHandlers() {
    document.addEventListener('mousemove', () => this.triggerOSD());

    window.addEventListener('keydown', (e) => {
      const keyCode = e.keyCode;
      const key = e.key;

      // Dedicated LG Remote Hardware Transport Keys (Rewind 412, Fast-Forward 417, Stop 413)
      if (keyCode === 412) {
        e.preventDefault();
        e.stopPropagation();
        this.seekBy(-10);
        return;
      }
      if (keyCode === 417) {
        e.preventDefault();
        e.stopPropagation();
        this.seekBy(10);
        return;
      }
      if (keyCode === 413) {
        e.preventDefault();
        e.stopPropagation();
        if (this.goBackToDetail) this.goBackToDetail();
        return;
      }

      // Media Play/Pause hardware key or Spacebar
      if (key === ' ' || keyCode === 179 || keyCode === 415 || keyCode === 19) {
        e.preventDefault();
        document.getElementById('player-btn-playpause').click();
        return;
      }

      // Instant D-Pad Seek when OSD is hidden (Left/Right seek without opening full bar)
      // Skip if Up Next card is visible so D-pad can switch between Play Now and Cancel
      const upNextVisible = !document.getElementById('player-upnext-card').classList.contains('hidden');
      if (!this.osdVisible && !this.activeMenuType && !upNextVisible) {
        if (key === 'ArrowLeft' || keyCode === 37) {
          e.preventDefault();
          e.stopPropagation();
          this.seekBy(-10, false);
          return;
        }
        if (key === 'ArrowRight' || keyCode === 39) {
          e.preventDefault();
          e.stopPropagation();
          this.seekBy(10, false);
          return;
        }
        if (key === 'ArrowUp' || keyCode === 38 || key === 'ArrowDown' || keyCode === 40) {
          e.preventDefault();
          e.stopPropagation();
          this.triggerOSD();
          return;
        }
      }

      this.triggerOSD();
      const cur = window.nav.getCurrent();

      // Left/Right on scrubber track seeks directly
      if (cur && cur.id === 'player-scrubber-track') {
        if (key === 'ArrowLeft' || keyCode === 37) {
          e.preventDefault();
          e.stopPropagation();
          this.seekBy(-15);
        } else if (key === 'ArrowRight' || keyCode === 39) {
          e.preventDefault();
          e.stopPropagation();
          this.seekBy(15);
        }
      }
    }, true);
  }

  /** Playback position in the whole file, or where a pending seek is heading. */
  currentPosition() {
    if (this.pendingSeekSec !== null) return this.pendingSeekSec;
    return this.hlsOffsetSec + document.getElementById('tv-video').currentTime;
  }

  seekBy(deltaSec, openOsd = true) {
    const video = document.getElementById('tv-video');
    const dur = this.totalDurationSec || video.duration;
    if (!dur) return;
    const target = Math.max(0, Math.min(dur, this.currentPosition() + deltaSec));
    this.seekTo(target, deltaSec > 0 ? `+${deltaSec}s` : `${deltaSec}s`, openOsd);
  }

  seekTo(targetSec, toastText = null, openOsd = true) {
    const video = document.getElementById('tv-video');
    const dur = this.totalDurationSec || video.duration;
    if (!dur) return;
    const clamped = Math.max(0, Math.min(dur, targetSec));

    const rel = clamped - this.hlsOffsetSec;
    const isBuffered = this.pendingSeekSec === null && rel >= 0 && video.duration && rel <= video.duration;
    if (!this.hlsMode) {
      video.currentTime = clamped;
    } else if (isBuffered) {
      video.currentTime = rel;
    } else {
      // Each restart launches a transcode on the server, so wait for repeated presses to settle
      this.pendingSeekSec = clamped;
      this.streamGeneration++;
      clearTimeout(this.seekTimer);
      this.seekTimer = setTimeout(() => {
        const track = this.availableAudioTracks[this.currentAudioIndex];
        this.startHlsStream(track ? track.index : 0, Math.floor(this.pendingSeekSec), video.paused);
      }, 400);
    }

    this.showToast(toastText || `Seek to ${this.formatTime(clamped)}`);
    if (openOsd) this.triggerOSD();
  }

  flushProgress(keepalive = false) {
    const video = document.getElementById('tv-video');
    const dur = this.totalDurationSec || video.duration;
    const cur = this.currentPosition();
    if (this.isLeaving || !dur || cur < 5) return Promise.resolve();
    return window.API.saveProgress(this.mediaId, Math.floor(cur), Math.floor(dur), keepalive);
  }

  syncPlayPauseIcon() {
    const video = document.getElementById('tv-video');
    const iconEl = document.getElementById('player-playpause-icon');
    if (!video || !iconEl) return;
    iconEl.setAttribute('data-lucide', video.paused ? 'play' : 'pause');
    if (window.lucide) lucide.createIcons();
  }

  showToast(msg) {
    const toast = document.getElementById('player-toast');
    if (!toast) return;
    toast.innerText = msg;
    toast.classList.remove('opacity-0');
    toast.classList.add('opacity-100');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      toast.classList.remove('opacity-100');
      toast.classList.add('opacity-0');
    }, 1800);
  }

  triggerOSD() {
    const osd = document.getElementById('player-osd');
    if (!osd) return;
    osd.style.opacity = '1';
    this.osdVisible = true;
    this.updateSubtitlePosition();
    if (this.osdTimer) clearTimeout(this.osdTimer);
    const video = document.getElementById('tv-video');
    if (video && !video.paused && !this.activeMenuType) {
      this.osdTimer = setTimeout(() => {
        osd.style.opacity = '0';
        this.osdVisible = false;
        this.updateSubtitlePosition();
      }, 4500);
    }
  }

  updateSubtitlePosition() {
    const subOverlay = document.getElementById('player-subtitle-overlay');
    if (!subOverlay) return;
    subOverlay.classList.remove('bottom-10', 'bottom-24', 'bottom-40', 'top-24');
    if (this.subPos === 'top') {
      subOverlay.classList.add('top-24');
    } else if (this.subPos === 'raised') {
      subOverlay.classList.add(this.osdVisible ? 'bottom-40' : 'bottom-24');
    } else {
      subOverlay.classList.add(this.osdVisible ? 'bottom-40' : 'bottom-10');
    }
  }

  openTrackMenu(type, anchorBtn, focusTabBar = false, restoreCtrlId = null) {
    const menu = document.getElementById('player-track-menu');
    const titleEl = document.getElementById('player-menu-title');
    const listEl = document.getElementById('player-menu-list');
    if (!menu || !listEl) return;

    this.activeMenuType = type;
    this.menuAnchorBtn = anchorBtn;
    listEl.innerHTML = '';

    const addOption = (label, isActive, onSelect) => {
      const btn = document.createElement('button');
      btn.className = `focusable w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-semibold text-left transition-all ${
        isActive ? 'bg-white text-black' : 'text-white/90 hover:bg-white/10'
      }`;
      btn.innerHTML = `
        <span class="truncate pr-2">${window.UI.escape(label)}</span>
        ${isActive ? '<i data-lucide="check" class="w-4 h-4 shrink-0"></i>' : ''}
      `;
      btn.onclick = () => {
        onSelect();
        this.closeTrackMenu();
      };
      listEl.appendChild(btn);
    };

    const addSegmentedRow = (rowLabel, items, menuType) => {
      const wrap = document.createElement('div');
      wrap.className = 'flex flex-col gap-1.5 py-1';
      const lbl = document.createElement('span');
      lbl.className = 'text-[10px] font-mono uppercase tracking-wider text-white/55 px-1';
      lbl.innerText = rowLabel;
      wrap.appendChild(lbl);

      const row = document.createElement('div');
      row.className = 'grid gap-1.5';
      row.style.gridTemplateColumns = `repeat(${items.length}, minmax(0, 1fr))`;

      items.forEach(item => {
        const b = document.createElement('button');
        b.className = `focusable py-2 px-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
          item.active
            ? 'bg-white text-black shadow'
            : 'bg-white/10 text-white/85 hover:bg-white/15'
        }`;
        b.innerHTML = item.html || item.label;
        b.onclick = () => {
          item.onClick();
          this.openTrackMenu(menuType, anchorBtn, false, b.dataset.ctrlId);
        };
        if (item.id) b.dataset.ctrlId = item.id;
        row.appendChild(b);
      });

      wrap.appendChild(row);
      listEl.appendChild(wrap);
    };

    if (type === 'audio') {
      menu.classList.remove('w-80');
      menu.classList.add('w-72');
      if (titleEl) titleEl.innerText = 'Audio Track';
      if (this.availableAudioTracks.length === 0) {
        addOption('Default Audio', true, () => {});
      } else {
        this.availableAudioTracks.forEach((track, idx) => {
          addOption(track.label || `Audio ${idx + 1}`, idx === this.currentAudioIndex, () => {
            this.selectAudioTrack(idx);
          });
        });
      }
    } else if (type === 'subs') {
      if (titleEl) titleEl.innerText = 'Subtitles';
      menu.classList.remove('w-72');
      menu.classList.add('w-96');

      // 3-Tab Segmented Header: [ Tracks ] [ Online ] [ Style & Sync ]
      const tabBar = document.createElement('div');
      tabBar.className = 'grid grid-cols-3 gap-1 p-1 rounded-xl bg-white/10 mb-2';
      [
        { key: 'tracks', label: 'Tracks' },
        { key: 'online', label: 'Online' },
        { key: 'style', label: 'Style & Sync' }
      ].forEach(t => {
        const isTabActive = this.subMenuTab === t.key;
        const tabBtn = document.createElement('button');
        tabBtn.className = `focusable py-1.5 rounded-lg text-[11px] font-bold uppercase tracking-wider transition-all ${
          isTabActive ? 'bg-white text-black shadow' : 'text-white/75 hover:text-white'
        }`;
        tabBtn.innerText = t.label;
        tabBtn.onclick = () => {
          this.subMenuTab = t.key;
          if (t.key === 'online' && this.onlineSubResults === null) {
            this.searchOnlineSubtitles();
          }
          this.openTrackMenu('subs', anchorBtn, true);
        };
        tabBar.appendChild(tabBtn);
      });
      listEl.appendChild(tabBar);

      if (this.subMenuTab === 'tracks') {
        addOption('Off', this.currentSubIndex === -1, () => this.selectSubtitleTrack(-1));
        this.availableSubtitles.forEach((sub, idx) => {
          addOption(sub.label || sub.language || `Track ${idx + 1}`, idx === this.currentSubIndex, () => {
            this.selectSubtitleTrack(idx);
          });
        });
      } else if (this.subMenuTab === 'online') {
        const searchBtn = document.createElement('button');
        searchBtn.className = 'focusable w-full py-2 px-3 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-white flex items-center justify-center gap-2 mb-1.5';
        searchBtn.innerHTML = '<i data-lucide="search" class="w-3.5 h-3.5"></i><span>Refresh Online Search</span>';
        searchBtn.onclick = () => this.searchOnlineSubtitles();
        listEl.appendChild(searchBtn);

        if (this.onlineSubLoading) {
          const msg = document.createElement('div');
          msg.className = 'text-xs text-white/60 text-center py-6';
          msg.innerText = 'Searching OpenSubtitles...';
          listEl.appendChild(msg);
        } else if (!this.onlineSubResults || this.onlineSubResults.length === 0) {
          const msg = document.createElement('div');
          msg.className = 'text-xs text-white/55 text-center py-6';
          msg.innerText = 'No online subtitles found (check OpenSubtitles API key in server config).';
          listEl.appendChild(msg);
        } else {
          this.onlineSubResults.forEach(item => {
            const dlBtn = document.createElement('button');
            dlBtn.className = 'focusable w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-white/[0.04] hover:bg-white/15 text-left text-xs text-white/90';
            const dlCount = item.downloads >= 1000 ? `${(item.downloads / 1000).toFixed(1)}k` : item.downloads;
            dlBtn.innerHTML = `
              <div class="min-w-0 flex-1">
                <div class="font-semibold truncate">${window.UI.escape(item.name || 'Subtitle')}</div>
                <div class="text-[10px] font-mono text-white/55 uppercase mt-0.5">${window.UI.escape(item.language || 'en')} · ${window.UI.escape(dlCount)} downloads</div>
              </div>
              <i data-lucide="download" class="w-3.5 h-3.5 shrink-0 text-white/75"></i>
            `;
            dlBtn.onclick = () => this.downloadOnlineSubtitle(item);
            listEl.appendChild(dlBtn);
          });
        }
      } else {
        // Style & Sync visual controls (stay open on click so user sees live changes)
        addSegmentedRow('Size', [
          { id: 'sz-s', label: 'Small', active: this.subSize === 'small', onClick: () => { this.subSize = 'small'; localStorage.setItem('vidlock_sub_size', 'small'); this.applySubtitleStyle(); } },
          { id: 'sz-m', label: 'Medium', active: this.subSize === 'medium', onClick: () => { this.subSize = 'medium'; localStorage.setItem('vidlock_sub_size', 'medium'); this.applySubtitleStyle(); } },
          { id: 'sz-l', label: 'Large', active: this.subSize === 'large', onClick: () => { this.subSize = 'large'; localStorage.setItem('vidlock_sub_size', 'large'); this.applySubtitleStyle(); } }
        ], 'subs');

        addSegmentedRow('Font', [
          { id: 'fnt-s', label: 'Sans', active: this.subFont === 'sans', onClick: () => { this.subFont = 'sans'; localStorage.setItem('vidlock_sub_font', 'sans'); this.applySubtitleStyle(); } },
          { id: 'fnt-r', label: 'Serif', active: this.subFont === 'serif', onClick: () => { this.subFont = 'serif'; localStorage.setItem('vidlock_sub_font', 'serif'); this.applySubtitleStyle(); } },
          { id: 'fnt-m', label: 'Mono', active: this.subFont === 'mono', onClick: () => { this.subFont = 'mono'; localStorage.setItem('vidlock_sub_font', 'mono'); this.applySubtitleStyle(); } }
        ], 'subs');

        addSegmentedRow('Color', [
          { id: 'col-w', html: '<span class="w-2.5 h-2.5 rounded-full bg-white border border-black/20"></span><span>White</span>', active: this.subColor === 'white', onClick: () => { this.subColor = 'white'; localStorage.setItem('vidlock_sub_color', 'white'); this.applySubtitleStyle(); } },
          { id: 'col-y', html: '<span class="w-2.5 h-2.5 rounded-full bg-yellow-300"></span><span>Yellow</span>', active: this.subColor === 'yellow', onClick: () => { this.subColor = 'yellow'; localStorage.setItem('vidlock_sub_color', 'yellow'); this.applySubtitleStyle(); } },
          { id: 'col-c', html: '<span class="w-2.5 h-2.5 rounded-full bg-cyan-300"></span><span>Cyan</span>', active: this.subColor === 'cyan', onClick: () => { this.subColor = 'cyan'; localStorage.setItem('vidlock_sub_color', 'cyan'); this.applySubtitleStyle(); } }
        ], 'subs');

        addSegmentedRow('Background', [
          { id: 'bg-p', label: 'Pill', active: this.subBg === 'pill', onClick: () => { this.subBg = 'pill'; localStorage.setItem('vidlock_sub_bg', 'pill'); this.applySubtitleStyle(); } },
          { id: 'bg-o', label: 'Outline', active: this.subBg === 'outline', onClick: () => { this.subBg = 'outline'; localStorage.setItem('vidlock_sub_bg', 'outline'); this.applySubtitleStyle(); } },
          { id: 'bg-s', label: 'Solid', active: this.subBg === 'solid', onClick: () => { this.subBg = 'solid'; localStorage.setItem('vidlock_sub_bg', 'solid'); this.applySubtitleStyle(); } }
        ], 'subs');

        addSegmentedRow('Bg Opacity', [
          { id: 'op-25', label: '25%', active: this.subOpacity === 25, onClick: () => { this.subOpacity = 25; localStorage.setItem('vidlock_sub_opacity', '25'); this.applySubtitleStyle(); } },
          { id: 'op-50', label: '50%', active: this.subOpacity === 50, onClick: () => { this.subOpacity = 50; localStorage.setItem('vidlock_sub_opacity', '50'); this.applySubtitleStyle(); } },
          { id: 'op-75', label: '75%', active: this.subOpacity === 75, onClick: () => { this.subOpacity = 75; localStorage.setItem('vidlock_sub_opacity', '75'); this.applySubtitleStyle(); } },
          { id: 'op-100', label: '100%', active: this.subOpacity === 100, onClick: () => { this.subOpacity = 100; localStorage.setItem('vidlock_sub_opacity', '100'); this.applySubtitleStyle(); } }
        ], 'subs');

        addSegmentedRow('Text Edge', [
          { id: 'edg-sh', label: 'Shadow', active: this.subEdge === 'shadow', onClick: () => { this.subEdge = 'shadow'; localStorage.setItem('vidlock_sub_edge', 'shadow'); this.applySubtitleStyle(); } },
          { id: 'edg-st', label: 'Stroke', active: this.subEdge === 'stroke', onClick: () => { this.subEdge = 'stroke'; localStorage.setItem('vidlock_sub_edge', 'stroke'); this.applySubtitleStyle(); } }
        ], 'subs');

        addSegmentedRow('Position', [
          { id: 'pos-b', label: 'Bottom', active: this.subPos === 'bottom', onClick: () => { this.subPos = 'bottom'; localStorage.setItem('vidlock_sub_pos', 'bottom'); this.updateSubtitlePosition(); } },
          { id: 'pos-r', label: 'Raised', active: this.subPos === 'raised', onClick: () => { this.subPos = 'raised'; localStorage.setItem('vidlock_sub_pos', 'raised'); this.updateSubtitlePosition(); } },
          { id: 'pos-t', label: 'Top', active: this.subPos === 'top', onClick: () => { this.subPos = 'top'; localStorage.setItem('vidlock_sub_pos', 'top'); this.updateSubtitlePosition(); } }
        ], 'subs');

        const offsetText = `${this.subOffsetSec >= 0 ? '+' : ''}${this.subOffsetSec.toFixed(1)}s`;
        addSegmentedRow(`Sync (${offsetText})`, [
          { id: 'sync-m', label: '−0.5s', active: false, onClick: () => { this.subOffsetSec = Math.round((this.subOffsetSec - 0.5) * 10) / 10; } },
          { id: 'sync-r', label: 'Reset', active: this.subOffsetSec === 0, onClick: () => { this.subOffsetSec = 0; } },
          { id: 'sync-p', label: '+0.5s', active: false, onClick: () => { this.subOffsetSec = Math.round((this.subOffsetSec + 0.5) * 10) / 10; } }
        ], 'subs');
      }
    } else if (type === 'video') {
      if (titleEl) titleEl.innerText = 'Video & Picture';
      menu.classList.remove('w-72');
      menu.classList.add('w-80');

      addSegmentedRow('Aspect / Zoom', [
        { id: 'fit-fit', label: 'Fit', active: this.videoFit === 'fit', onClick: () => { this.videoFit = 'fit'; localStorage.setItem('vidlock_video_fit', 'fit'); this.applyVideoStyle(); } },
        { id: 'fit-fill', label: 'Fill', active: this.videoFit === 'fill', onClick: () => { this.videoFit = 'fill'; localStorage.setItem('vidlock_video_fit', 'fill'); this.applyVideoStyle(); } },
        { id: 'fit-str', label: 'Stretch', active: this.videoFit === 'stretch', onClick: () => { this.videoFit = 'stretch'; localStorage.setItem('vidlock_video_fit', 'stretch'); this.applyVideoStyle(); } }
      ], 'video');

      addSegmentedRow('Picture Mode', [
        { id: 'pic-std', label: 'Standard', active: this.pictureMode === 'standard', onClick: () => { this.pictureMode = 'standard'; localStorage.setItem('vidlock_picture_mode', 'standard'); this.applyVideoStyle(); } },
        { id: 'pic-viv', label: 'Vivid', active: this.pictureMode === 'vivid', onClick: () => { this.pictureMode = 'vivid'; localStorage.setItem('vidlock_picture_mode', 'vivid'); this.applyVideoStyle(); } },
        { id: 'pic-cin', label: 'Cinema', active: this.pictureMode === 'cinema', onClick: () => { this.pictureMode = 'cinema'; localStorage.setItem('vidlock_picture_mode', 'cinema'); this.applyVideoStyle(); } },
        { id: 'pic-ngt', label: 'Night', active: this.pictureMode === 'night', onClick: () => { this.pictureMode = 'night'; localStorage.setItem('vidlock_picture_mode', 'night'); this.applyVideoStyle(); } }
      ], 'video');

      addSegmentedRow('Auto-Next Episode', [
        { id: 'next-on', label: 'ON', active: this.autoNext === true, onClick: () => { this.autoNext = true; localStorage.setItem('vidlock_auto_next', 'true'); } },
        { id: 'next-off', label: 'OFF', active: this.autoNext === false, onClick: () => { this.autoNext = false; localStorage.setItem('vidlock_auto_next', 'false'); } }
      ], 'video');
    } else if (type === 'episodes') {
      if (titleEl) titleEl.innerText = 'Episodes';
      menu.classList.remove('w-72');
      menu.classList.add('w-96');

      const seasons = [...new Set(this.seriesEpisodes.map(e => e.season || 1))].sort((a, b) => a - b);
      if (seasons.length > 1) {
        const seasonBar = document.createElement('div');
        seasonBar.className = 'flex items-center gap-1.5 overflow-x-auto pb-2 mb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';
        seasons.forEach(s => {
          const sBtn = document.createElement('button');
          const active = s === this.epMenuSeason;
          sBtn.className = `focusable px-3 py-1 rounded-full text-[11px] font-bold shrink-0 ${
            active ? 'bg-white text-black' : 'bg-white/10 text-white/80'
          }`;
          sBtn.innerText = `S${s}`;
          sBtn.onclick = () => {
            this.epMenuSeason = s;
            this.openTrackMenu('episodes', anchorBtn, true);
          };
          seasonBar.appendChild(sBtn);
        });
        listEl.appendChild(seasonBar);
      }

      const seasonEps = this.seriesEpisodes.filter(e => (e.season || 1) === this.epMenuSeason);
      seasonEps.forEach(ep => {
        const isCurrent = String(ep.id) === String(this.mediaId);
        let epName = `Episode ${ep.episode_start || 1}`;
        if (ep.filename) {
          let clean = ep.filename.replace(/\.[^/.]+$/, '').replace(/S\d+E\d+/i, '').replace(/1080p|720p|2160p|WEB-DL|BluRay|x264|x265|DTS|HBO|NF/gi, '').replace(/\./g, ' ').trim();
          if (clean.length > 2) epName = `E${ep.episode_start || 1} · ${clean}`;
        }
        addOption(epName, isCurrent, () => {
          if (!isCurrent) this.goToEpisode(ep);
        });
      });
    } else if (type === 'speed') {
      menu.classList.remove('w-80');
      menu.classList.add('w-72');
      if (titleEl) titleEl.innerText = 'Playback Speed';
      this.speeds.forEach((rate, idx) => {
        addOption(`${rate}x`, idx === this.speedIndex, () => {
          this.speedIndex = idx;
          const video = document.getElementById('tv-video');
          if (video) video.playbackRate = rate;
          const speedLabel = document.getElementById('player-speed-label');
          if (speedLabel) speedLabel.innerText = `${rate}x`;
          this.showToast(`Speed: ${rate}x`);
        });
      });
    }

    menu.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
    this.triggerOSD();
    const video = document.getElementById('tv-video');
    if (video) this.renderActiveSubtitleCue(this.hlsOffsetSec + video.currentTime);
    window.nav.scan();
    let targetFocus = null;
    if (restoreCtrlId) {
      targetFocus = listEl.querySelector(`[data-ctrl-id="${restoreCtrlId}"]`);
    } else if (focusTabBar) {
      targetFocus = listEl.querySelector('.focusable');
    } else {
      targetFocus = listEl.querySelector('.focusable');
    }
    if (targetFocus) {
      const idx = window.nav.elements.indexOf(targetFocus);
      if (idx !== -1) window.nav.focus(idx);
    }
  }

  closeTrackMenu() {
    const menu = document.getElementById('player-track-menu');
    if (menu) {
      menu.classList.add('hidden');
      menu.classList.remove('w-80', 'w-96');
      menu.classList.add('w-72');
    }
    this.activeMenuType = null;
    const video = document.getElementById('tv-video');
    if (video) this.renderActiveSubtitleCue(this.hlsOffsetSec + video.currentTime);
    window.nav.scan();
    if (this.menuAnchorBtn) {
      const idx = window.nav.elements.indexOf(this.menuAnchorBtn);
      if (idx !== -1) window.nav.focus(idx);
      this.menuAnchorBtn = null;
    }
    this.triggerOSD();
  }

  async searchOnlineSubtitles() {
    if (this.onlineSubLoading) return;
    this.onlineSubLoading = true;
    if (this.activeMenuType === 'subs' && this.subMenuTab === 'online') {
      this.openTrackMenu('subs', this.menuAnchorBtn, true);
    }
    try {
      const data = await window.API.get(`/api/subtitles/search?id=${this.mediaId}`);
      this.onlineSubResults = data && Array.isArray(data.results) ? data.results : [];
    } catch {
      this.onlineSubResults = [];
    } finally {
      this.onlineSubLoading = false;
      if (this.activeMenuType === 'subs' && this.subMenuTab === 'online') {
        this.openTrackMenu('subs', this.menuAnchorBtn, true);
      }
    }
  }

  async downloadOnlineSubtitle(item) {
    this.showToast('Downloading subtitle...');
    const previousUrls = this.availableSubtitles.map(s => s.url);
    try {
      const res = await window.API.post('/api/subtitles/download', {
        mediaId: this.mediaId,
        file_id: item.file_id,
        language: item.language || 'en',
        subName: item.name || 'subtitle'
      });
      if (res && res.success) {
        const subs = await window.API.getSubtitles(this.mediaId);
        this.availableSubtitles = Array.isArray(subs) ? subs : [];
        // The list order depends on the server's directory listing, so find the new file by path
        const savedAs = res.path ? `path=${encodeURIComponent(res.path)}` : null;
        let newIdx = this.availableSubtitles.findIndex(s => savedAs && s.url.indexOf(savedAs) !== -1);
        if (newIdx === -1) newIdx = this.availableSubtitles.findIndex(s => previousUrls.indexOf(s.url) === -1);
        if (newIdx === -1) {
          this.showToast('Subtitle saved, but not found in the track list');
          return;
        }
        await this.selectSubtitleTrack(newIdx);
        this.subMenuTab = 'tracks';
        this.closeTrackMenu();
      } else {
        this.showToast('Subtitle download failed');
      }
    } catch {
      this.showToast('Subtitle download failed');
    }
  }

  async selectAudioTrack(idx) {
    if (idx === this.currentAudioIndex) return;
    this.currentAudioIndex = idx;
    const track = this.availableAudioTracks[idx];
    if (!track) return;

    const label = document.getElementById('player-audio-label');
    if (label) label.innerText = track.label || `Audio ${idx + 1}`;

    const video = document.getElementById('tv-video');
    const bufferingEl = document.getElementById('player-buffering');
    const savedTime = Math.floor(this.currentPosition());
    const wasPaused = video.paused;
    if (video.duration && !this.hlsInstance) this.totalDurationSec = video.duration;
    this.streamGeneration++;
    clearTimeout(this.seekTimer);
    this.pendingSeekSec = null;

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    if (bufferingEl) bufferingEl.classList.remove('hidden');
    this.showToast(`Switching audio to ${track.label || 'Track ' + (idx + 1)}...`);

    // Track 0 (default) can use Direct Stream only if audio codec is browser-native
    if (idx === 0 && !this.forceHls) {
      this.hlsMode = false;
      this.hlsOffsetSec = 0;
      video.src = window.API.getStreamUrl(this.mediaId);
      video.addEventListener('loadedmetadata', () => {
        video.currentTime = savedTime;
        if (!wasPaused) video.play().catch(() => {});
      }, { once: true });
      return;
    }

    // await so hlsOffsetSec is correctly set from X-HLS-Actual-Start before playback begins
    await this.startHlsStream(track.index, savedTime, wasPaused);
  }

  async startHlsStream(trackIndex, startSec, wasPaused = false) {
    const video = document.getElementById('tv-video');
    const bufferingEl = document.getElementById('player-buffering');
    const generation = ++this.streamGeneration;
    clearTimeout(this.seekTimer);
    this.hlsMode = true;
    this.pendingSeekSec = startSec;

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }
    if (bufferingEl) bufferingEl.classList.remove('hidden');

    const hlsUrl = window.API.resolveUrl(`/api/hls/${this.mediaId}/${trackIndex}/${startSec}/playlist.m3u8`);

    // Pre-fetch playlist via GET (not HEAD) to read X-HLS-Actual-Start header.
    // HEAD requests on streaming routes can silently fail or not flush headers in Next.js.
    // We abort after reading headers so we don't consume the body.
    let actualStart = startSec;
    try {
      const ctrl = new AbortController();
      const fetchRes = await fetch(hlsUrl, { cache: 'no-store', signal: ctrl.signal, headers: window.API.tvHeaders() });
      const hdr = fetchRes.headers.get('X-HLS-Actual-Start');
      ctrl.abort(); // discard body — we only needed the headers
      if (hdr !== null) {
        const parsed = parseFloat(hdr);
        if (!isNaN(parsed)) actualStart = parsed;
      }
      console.log(`[HLS] requestedStart=${startSec} actualStart=${actualStart} drift=${(actualStart - startSec).toFixed(3)}s`);
    } catch (err) {
      if (!err || err.name !== 'AbortError') {
        console.warn('[HLS] header pre-fetch failed, using requestedStart', err);
      }
    }
    // A newer seek, track change or exit happened while the playlist was being prepared
    if (generation !== this.streamGeneration) return;
    this.hlsOffsetSec = actualStart;
    this.pendingSeekSec = null;

    if (window.Hls && window.Hls.isSupported()) {
      const self = this;
      const hls = new window.Hls({
        enableWorker: true,
        xhrSetup: (xhr, url) => {
          // The pairing token, as on every other request to the server. hls.js calls this before opening the
          // request (and again after opening it if setting a header threw), so open it here first.
          if (!xhr.readyState) xhr.open('GET', url, true);
          const headers = window.API.tvHeaders();
          Object.keys(headers).forEach(name => xhr.setRequestHeader(name, headers[name]));
          if (url.includes('playlist.m3u8')) {
            xhr.addEventListener('load', () => {
              if (self.hlsInstance !== hls) return;
              const headerVal = xhr.getResponseHeader('X-HLS-Actual-Start');
              if (headerVal !== null) {
                const parsed = parseFloat(headerVal);
                if (!isNaN(parsed) && parsed !== self.hlsOffsetSec) {
                  console.log(`[HLS] xhrSetup correcting hlsOffsetSec: ${self.hlsOffsetSec} → ${parsed}`);
                  self.hlsOffsetSec = parsed;
                }
              }
            });
          }
        }
      });
      this.hlsInstance = hls;
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (!wasPaused) video.play().catch(() => {});
      });
      // After manifest loads, store total duration if available
      hls.on(window.Hls.Events.LEVEL_LOADED, (_, data) => {
        if (data && data.details && data.details.totalduration && isFinite(data.details.totalduration)) {
          const estimated = actualStart + data.details.totalduration;
          if (estimated > this.totalDurationSec) {
            this.totalDurationSec = estimated;
          }
        }
      });
      hls.on(window.Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          this.showToast('Stream load failed');
          bufferingEl.classList.add('hidden');
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
      video.addEventListener('loadedmetadata', () => {
        if (!wasPaused) video.play().catch(() => {});
      }, { once: true });
    } else {
      this.showToast('HLS not supported on this browser');
    }
  }

  async selectSubtitleTrack(idx) {
    this.currentSubIndex = idx;
    const subLabel = document.getElementById('player-subs-label');
    const overlay = document.getElementById('player-subtitle-overlay');
    const textEl = document.getElementById('player-subtitle-text');

    if (idx === -1) {
      this.parsedCues = [];
      if (subLabel) subLabel.innerText = 'Subtitles: Off';
      if (overlay) overlay.classList.add('hidden');
      if (textEl) textEl.innerText = '';
      this.showToast('Subtitles Off');
      return;
    }

    const sub = this.availableSubtitles[idx];
    if (!sub) return;
    const name = sub.label || sub.language || 'On';
    if (subLabel) subLabel.innerText = name;
    this.showToast(`Loading subtitles...`);

    try {
      const vttText = await window.API.getText(sub.url);
      this.parsedCues = this.parseVtt(vttText);
      const video = document.getElementById('tv-video');
      if (video) this.renderActiveSubtitleCue(this.hlsOffsetSec + video.currentTime);
      this.showToast(`Subtitles: ${name}`);
    } catch (err) {
      console.error('Failed to load subtitles:', err);
      this.parsedCues = [];
      this.showToast('Failed to load subtitles');
    }
  }

  parseVtt(vttText) {
    const cues = [];
    const blocks = vttText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n{2,}/);
    const parseTimestamp = (ts) => {
      // Handle both HH:MM:SS.mmm and MM:SS.mmm formats, with comma or period decimal
      const cleaned = ts.trim().replace(',', '.');
      const parts = cleaned.split(':');
      if (parts.length === 3) {
        return parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
      }
      if (parts.length === 2) {
        return parseFloat(parts[0]) * 60 + parseFloat(parts[1]);
      }
      return 0;
    };

    for (const block of blocks) {
      const lines = block.trim().split('\n');
      const timeLineIdx = lines.findIndex(l => l.includes('-->'));
      if (timeLineIdx === -1) continue;
      // Strip position/alignment cue settings after the timestamps (e.g. "00:01:00.500 --> 00:01:02.000 align:center")
      const timeLine = lines[timeLineIdx];
      const arrowIdx = timeLine.indexOf('-->');
      const startStr = timeLine.substring(0, arrowIdx).trim();
      const afterArrow = timeLine.substring(arrowIdx + 3).trim();
      const endStr = afterArrow.split(/\s+/)[0]; // Take only the timestamp, ignore cue settings
      const start = parseTimestamp(startStr);
      const end = parseTimestamp(endStr);
      const text = lines
        .slice(timeLineIdx + 1)
        .join('\n')
        .replace(/\{[^}]+\}/g, '') // Strip SSA/ASS tags
        .replace(/<[^>]+>/g, '')    // Strip VTT/HTML inline tags
        .trim();
      if (text && !isNaN(start) && !isNaN(end) && end > start) {
        cues.push({ start, end, text });
      }
    }
    return cues;
  }

  applySubtitleStyle() {
    const textEl = document.getElementById('player-subtitle-text');
    if (!textEl) return;

    const sizeClass = this.subSize === 'small'
      ? 'text-base sm:text-lg'
      : this.subSize === 'large'
        ? 'text-2xl sm:text-3xl'
        : 'text-xl sm:text-2xl';

    const fontClass = this.subFont === 'serif'
      ? 'font-serif'
      : this.subFont === 'mono'
        ? 'font-mono'
        : 'font-sans';

    const colorClass = this.subColor === 'yellow'
      ? 'text-yellow-300'
      : this.subColor === 'cyan'
        ? 'text-cyan-300'
        : 'text-white';

    const edgeClass = this.subEdge === 'stroke' ? 'sub-edge-stroke' : 'sub-edge-shadow';

    const alpha = Math.max(0.25, Math.min(1, (this.subOpacity || 75) / 100));
    if (this.subBg === 'outline') {
      textEl.style.backgroundColor = 'transparent';
      textEl.style.backdropFilter = 'none';
    } else if (this.subBg === 'solid') {
      textEl.style.backgroundColor = `rgba(0, 0, 0, ${Math.min(1, alpha + 0.15)})`;
      textEl.style.backdropFilter = 'none';
    } else {
      textEl.style.backgroundColor = `rgba(0, 0, 0, ${alpha})`;
      textEl.style.backdropFilter = 'blur(12px)';
    }

    textEl.className = `inline-block px-4 py-1.5 rounded-xl font-semibold leading-snug shadow-lg ${sizeClass} ${fontClass} ${colorClass} ${edgeClass}`;
    this.updateSubtitlePosition();
  }

  applyVideoStyle() {
    const video = document.getElementById('tv-video');
    if (!video) return;

    video.classList.remove('object-contain', 'object-cover', 'object-fill');
    if (this.videoFit === 'fill') {
      video.classList.add('object-cover');
    } else if (this.videoFit === 'stretch') {
      video.classList.add('object-fill');
    } else {
      video.classList.add('object-contain');
    }

    const filterMap = {
      standard: 'none',
      vivid: 'contrast(1.08) saturate(1.22) brightness(1.03)',
      cinema: 'contrast(1.06) sepia(0.08) saturate(1.08)',
      night: 'brightness(0.82) contrast(0.95)'
    };
    video.style.filter = filterMap[this.pictureMode] || 'none';
  }

  startCueLoop() {
    this.stopCueLoop();
    const tick = () => {
      const video = document.getElementById('tv-video');
      if (video && !video.paused) {
        this.renderActiveSubtitleCue(this.hlsOffsetSec + video.currentTime);
        this.cueRafId = requestAnimationFrame(tick);
      }
    };
    this.cueRafId = requestAnimationFrame(tick);
  }

  stopCueLoop() {
    if (this.cueRafId) {
      cancelAnimationFrame(this.cueRafId);
      this.cueRafId = null;
    }
  }

  renderActiveSubtitleCue(curTime) {
    const overlay = document.getElementById('player-subtitle-overlay');
    const textEl = document.getElementById('player-subtitle-text');
    if (!overlay || !textEl) return;

    const isStylePreviewMode = this.activeMenuType === 'subs' && this.subMenuTab === 'style';

    if (this.currentSubIndex !== -1 && this.parsedCues.length > 0) {
      // subOffsetSec > 0 = subtitles appear later (delay) → subtract from curTime so we look up earlier cues
      const t = curTime - this.subOffsetSec;
      const activeList = this.parsedCues.filter(c => t >= c.start && t < c.end);

      if (activeList.length > 0) {
        textEl.innerText = activeList.map(c => c.text).join('\n');
        overlay.classList.remove('hidden');
        return;
      }
    }

    // Show sample preview ONLY when Style & Sync tab is open and no active subtitle cue is on screen
    if (isStylePreviewMode) {
      textEl.innerText = 'Sample subtitle preview — Adjust style & sync';
      overlay.classList.remove('hidden');
      return;
    }

    overlay.classList.add('hidden');
  }

  formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const total = Math.floor(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.playerApp = new PlayerView();
});
