// Fullscreen Video Player Controller
class PlayerView {
  constructor() {
    this.params = new URLSearchParams(window.location.search);
    this.mediaId = this.params.get('id');
    this.mediaTitle = this.params.get('title') || 'Now Playing';
    this.osdTimer = null;
    this.availableAudioTracks = [];
    this.availableSubtitles = [];
    this.currentAudioIndex = 0;
    this.currentSubIndex = -1;
    this.init();
  }

  async init() {
    lucide.createIcons();
    if (!this.mediaId) {
      window.location.href = 'index.html';
      return;
    }

    const video = document.getElementById('tv-video');
    const titleEl = document.getElementById('player-title');
    titleEl.innerText = decodeURIComponent(this.mediaTitle);

    video.src = `${window.API.serverUrl}/api/stream?id=${this.mediaId}`;
    video.play().catch(() => {});

    this.initControls();
    this.triggerOSD();
    window.nav.scan();

    const playPauseBtn = document.getElementById('player-btn-playpause');
    if (playPauseBtn) {
      const idx = window.nav.elements.indexOf(playPauseBtn);
      if (idx !== -1) window.nav.focus(idx);
    }

    // Load audio and subtitles
    window.API.getAudioTracks(this.mediaId).then(tracks => {
      this.availableAudioTracks = Array.isArray(tracks) ? tracks : [];
      if (this.availableAudioTracks.length > 0) {
        document.getElementById('player-audio-label').innerText = this.availableAudioTracks[0].label || 'Default Audio';
      }
    }).catch(() => {});

    window.API.getSubtitles(this.mediaId).then(subs => {
      this.availableSubtitles = Array.isArray(subs) ? subs : [];
      document.getElementById('player-subs-label').innerText = this.availableSubtitles.length > 0 ? "Subtitles: Off" : "No Subs";
    }).catch(() => {});
  }

  initControls() {
    const video = document.getElementById('tv-video');
    const btnBack = document.getElementById('player-btn-back');
    const btnPlayPause = document.getElementById('player-btn-playpause');
    const btnRewind = document.getElementById('player-btn-rewind');
    const btnForward = document.getElementById('player-btn-forward');
    const btnAudio = document.getElementById('player-btn-audio');
    const btnSubs = document.getElementById('player-btn-subs');
    const scrubberTrack = document.getElementById('player-scrubber-track');

    if (btnBack) {
      btnBack.onclick = () => history.back();
    }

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

      if (Math.floor(cur) % 10 === 0) {
        window.API.saveProgress(this.mediaId, Math.floor(cur), Math.floor(dur));
      }
    };
  }

  triggerOSD() {
    const osd = document.getElementById('player-osd');
    if (!osd) return;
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
}

document.addEventListener('DOMContentLoaded', () => {
  window.playerApp = new PlayerView();
});
