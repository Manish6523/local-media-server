// VidLock webOS Settings Page Controller
class SettingsView {
  constructor() {
    this.config = {};
    this.currentBrowsePath = '';
    this.parentBrowsePath = '';
    this.isScanning = false;
    this.init();
  }

  async init() {
    if (window.lucide) lucide.createIcons();

    const inputIp = document.getElementById('input-server-ip');
    if (inputIp) inputIp.value = window.API.serverUrl;
    this.updateSidebarIp();

    this.bindServerControls();
    this.bindPreferenceToggles();
    this.bindFolderBrowser();
    this.bindScanButton();
    this.bindResetButton();

    await this.loadServerData();

    window.nav.scan();
    const firstFocus = document.getElementById('input-server-ip');
    if (firstFocus) {
      const idx = window.nav.elements.indexOf(firstFocus);
      if (idx !== -1) window.nav.focus(idx);
    }
  }

  updateSidebarIp() {
    const label = document.getElementById('label-server-ip');
    if (label && window.API) {
      label.innerText = window.API.serverUrl.replace(/^https?:\/\//, '');
    }
  }

  setConnectionBadge(ok, text) {
    const dot = document.getElementById('conn-dot');
    const sidebarDot = document.getElementById('sidebar-status-dot');
    const label = document.getElementById('conn-text');
    if (dot) {
      dot.className = `w-2 h-2 rounded-full ${ok ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-rose-400'}`;
    }
    if (sidebarDot) {
      sidebarDot.className = `w-2.5 h-2.5 rounded-full ${ok ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,1)]' : 'bg-rose-400'}`;
    }
    if (label) label.innerText = text;
  }

  async loadServerData() {
    const t0 = performance.now();
    try {
      const [sysInfo, config, media] = await Promise.all([
        window.API.get('/api/system-info'),
        window.API.getConfig(),
        window.API.get(`/api/media?includeOffline=true&t=${Date.now()}`)
      ]);

      const ms = Math.round(performance.now() - t0);
      this.setConnectionBadge(true, `Connected · ${ms}ms`);

      // System Info
      if (sysInfo) {
        document.getElementById('sys-platform').innerText = `${sysInfo.type || sysInfo.platform || 'Unknown'} (${sysInfo.release || ''})`;
        document.getElementById('sys-gpu').innerText = sysInfo.gpu?.label || 'CPU Software';
        document.getElementById('sys-encoder').innerText = sysInfo.gpu?.encoder || 'libx264';
        document.getElementById('sys-version').innerText = `v${sysInfo.version || '0.1.0'}`;
      }

      // Config
      this.config = config || {};
      this.renderToggleBadge('badge-auto-trailer', this.config.enableAutoTrailerBg !== false);
      this.renderToggleBadge('badge-offline-media', Boolean(this.config.showOfflineMedia));

      const lastScanEl = document.getElementById('last-scan-label');
      if (lastScanEl) {
        lastScanEl.innerText = this.config.lastScan
          ? `Last scan: ${new Date(this.config.lastScan).toLocaleString()}`
          : 'Last scan: Never';
      }

      this.renderMediaPaths();

      // Library Stats
      const list = Array.isArray(media) ? media : [];
      const movies = list.filter(m => m.type === 'movie');
      const episodes = list.filter(m => m.type === 'show');
      const uniqueShows = new Set(episodes.map(e => e.title.trim().toLowerCase()));
      const favs = list.filter(m => m.is_favorite);

      document.getElementById('stat-movies').innerText = movies.length;
      document.getElementById('stat-shows').innerText = uniqueShows.size;
      document.getElementById('stat-episodes').innerText = episodes.length;
      document.getElementById('stat-favorites').innerText = favs.length;
    } catch (err) {
      console.error('Settings load failed:', err);
      this.setConnectionBadge(false, 'Server Unreachable');
    }
  }

  renderToggleBadge(id, isOn) {
    const el = document.getElementById(id);
    if (!el) return;
    if (isOn) {
      el.innerText = 'ON';
      el.className = 'px-3.5 py-1.5 rounded-full text-[11px] font-bold uppercase tracking-wider shrink-0 bg-white text-black';
    } else {
      el.innerText = 'OFF';
      el.className = 'px-3.5 py-1.5 rounded-full text-[11px] font-bold uppercase tracking-wider shrink-0 bg-white/10 text-white/60 border border-white/15';
    }
  }

  bindServerControls() {
    const inputIp = document.getElementById('input-server-ip');
    const btnTest = document.getElementById('btn-test-connection');
    const btnSave = document.getElementById('btn-save-server');
    const statusMsg = document.getElementById('server-status-msg');

    document.querySelectorAll('.btn-preset').forEach(btn => {
      btn.onclick = () => {
        inputIp.value = btn.getAttribute('data-ip');
        statusMsg.innerText = 'Preset selected — click Test or Save';
      };
    });

    if (btnTest) {
      btnTest.onclick = async () => {
        const testUrl = inputIp.value.trim().replace(/\/+$/, '');
        statusMsg.innerText = 'Testing connection...';
        const t0 = performance.now();
        try {
          const res = await fetch(`${testUrl}/api/system-info`, { cache: 'no-store' });
          const ms = Math.round(performance.now() - t0);
          statusMsg.innerText = res.ok ? `✓ Connected (${ms}ms)` : `✗ HTTP ${res.status}`;
        } catch {
          statusMsg.innerText = '✗ Could not reach server';
        }
      };
    }

    if (btnSave) {
      btnSave.onclick = async () => {
        const newUrl = inputIp.value.trim().replace(/\/+$/, '');
        if (!newUrl) return;
        window.API.setServerUrl(newUrl);
        this.updateSidebarIp();
        statusMsg.innerText = 'Saved! Reloading server info...';
        await this.loadServerData();
        statusMsg.innerText = '✓ Connected and saved';
      };
    }
  }

  bindPreferenceToggles() {
    // 1. Server: enableAutoTrailerBg
    const btnTrailer = document.getElementById('toggle-auto-trailer');
    if (btnTrailer) {
      btnTrailer.onclick = async () => {
        const nextVal = !(this.config.enableAutoTrailerBg !== false);
        this.config.enableAutoTrailerBg = nextVal;
        this.renderToggleBadge('badge-auto-trailer', nextVal);
        try {
          await window.API.post('/api/config', { enableAutoTrailerBg: nextVal });
        } catch (err) {
          console.error('Failed to save enableAutoTrailerBg:', err);
        }
      };
    }

    // 2. Server: showOfflineMedia
    const btnOffline = document.getElementById('toggle-offline-media');
    if (btnOffline) {
      btnOffline.onclick = async () => {
        const nextVal = !Boolean(this.config.showOfflineMedia);
        this.config.showOfflineMedia = nextVal;
        this.renderToggleBadge('badge-offline-media', nextVal);
        try {
          await window.API.post('/api/config', { showOfflineMedia: nextVal });
        } catch (err) {
          console.error('Failed to save showOfflineMedia:', err);
        }
      };
    }

    // 3. Local TV Pref: Auto-rotate hero
    const btnRotate = document.getElementById('toggle-auto-rotate');
    if (btnRotate) {
      const currentRotate = localStorage.getItem('vidlock_auto_rotate') !== 'false';
      this.renderToggleBadge('badge-auto-rotate', currentRotate);
      btnRotate.onclick = () => {
        const nextVal = localStorage.getItem('vidlock_auto_rotate') === 'false';
        localStorage.setItem('vidlock_auto_rotate', nextVal ? 'true' : 'false');
        this.renderToggleBadge('badge-auto-rotate', nextVal);
      };
    }
  }

  renderMediaPaths() {
    const pathsEl = document.getElementById('media-paths-list');
    if (!pathsEl) return;

    const paths = Array.isArray(this.config.mediaPaths) ? this.config.mediaPaths : [];
    pathsEl.innerHTML = '';

    if (paths.length === 0) {
      pathsEl.innerHTML = '<div class="text-xs font-mono text-white/50 bg-black/30 rounded-xl p-3 border border-white/10">No folders configured</div>';
      return;
    }

    paths.forEach((folderPath, idx) => {
      const row = document.createElement('div');
      row.className = 'flex items-center justify-between gap-2 bg-black/30 rounded-xl px-3 py-2.5 border border-white/10';
      row.innerHTML = `
        <span class="text-xs font-mono text-white/85 truncate">${folderPath}</span>
        <button class="btn-remove-path focusable px-2.5 py-1 rounded-lg bg-white/10 hover:bg-rose-500/30 text-[11px] font-bold text-white/75 hover:text-white shrink-0" data-idx="${idx}">Remove</button>
      `;
      row.querySelector('.btn-remove-path').onclick = async () => {
        const nextPaths = paths.filter((_, i) => i !== idx);
        await this.saveMediaPaths(nextPaths);
      };
      pathsEl.appendChild(row);
    });

    if (window.nav) window.nav.scan();
  }

  async saveMediaPaths(nextPaths) {
    try {
      await window.API.post('/api/config', { mediaPaths: nextPaths });
      this.config.mediaPaths = nextPaths;
      this.renderMediaPaths();
    } catch (err) {
      console.error('Failed to save mediaPaths:', err);
    }
  }

  bindFolderBrowser() {
    const btnToggle = document.getElementById('btn-toggle-folder-browser');
    const panel = document.getElementById('folder-browser-panel');
    const btnUp = document.getElementById('fb-btn-up');
    const btnHome = document.getElementById('fb-btn-home');
    const btnC = document.getElementById('fb-btn-drive-c');
    const btnD = document.getElementById('fb-btn-drive-d');
    const btnAdd = document.getElementById('fb-btn-add-current');

    if (!btnToggle || !panel) return;

    btnToggle.onclick = async () => {
      const isHidden = panel.classList.contains('hidden');
      if (isHidden) {
        panel.classList.remove('hidden');
        await this.browseFolder(this.currentBrowsePath || '');
      } else {
        panel.classList.add('hidden');
      }
      if (window.nav) window.nav.scan();
    };

    if (btnUp) {
      btnUp.onclick = () => {
        if (this.parentBrowsePath) this.browseFolder(this.parentBrowsePath);
      };
    }
    if (btnHome) btnHome.onclick = () => this.browseFolder('');
    if (btnC) btnC.onclick = () => this.browseFolder('C:\\');
    if (btnD) btnD.onclick = () => this.browseFolder('D:\\');

    if (btnAdd) {
      btnAdd.onclick = async () => {
        if (!this.currentBrowsePath) return;
        const existing = Array.isArray(this.config.mediaPaths) ? this.config.mediaPaths : [];
        if (!existing.includes(this.currentBrowsePath)) {
          await this.saveMediaPaths([...existing, this.currentBrowsePath]);
        }
        panel.classList.add('hidden');
        if (window.nav) window.nav.scan();
      };
    }
  }

  async browseFolder(targetPath) {
    const pathEl = document.getElementById('fb-current-path');
    const listEl = document.getElementById('fb-list');
    const hintEl = document.getElementById('fb-video-hint');
    if (!listEl) return;

    listEl.innerHTML = '<div class="text-xs text-white/50 py-2">Loading folders...</div>';
    try {
      const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
      const data = await window.API.get(`/api/browse-fs${q}`);
      this.currentBrowsePath = data.path || targetPath;
      this.parentBrowsePath = data.parentPath || '';

      if (pathEl) pathEl.innerText = this.currentBrowsePath;
      if (hintEl) hintEl.innerText = `${data.videoCount || 0} video file${data.videoCount === 1 ? '' : 's'} here`;

      listEl.innerHTML = '';
      const folders = (data.items || []).filter(f => !f.isHidden);
      if (folders.length === 0) {
        listEl.innerHTML = '<div class="text-xs text-white/45 py-2">No subfolders</div>';
      } else {
        folders.forEach(folder => {
          const btn = document.createElement('button');
          btn.className = 'focusable w-full flex items-center gap-2.5 px-3 py-2 rounded-xl bg-white/[0.04] hover:bg-white/10 text-left text-xs text-white/90';
          btn.innerHTML = `<i data-lucide="folder" class="w-3.5 h-3.5 text-amber-300 shrink-0"></i><span class="truncate font-mono">${folder.name}</span>`;
          btn.onclick = () => this.browseFolder(folder.path);
          listEl.appendChild(btn);
        });
      }

      if (window.lucide) lucide.createIcons();
      if (window.nav) {
        window.nav.scan();
        const nextFocus = listEl.querySelector('.focusable') || document.getElementById('fb-btn-up');
        if (nextFocus) {
          const idx = window.nav.elements.indexOf(nextFocus);
          if (idx !== -1) window.nav.focus(idx);
        }
      }
    } catch (err) {
      listEl.innerHTML = '<div class="text-xs text-rose-300 py-2">Folder not accessible</div>';
    }
  }

  bindScanButton() {
    const btnScan = document.getElementById('btn-scan-library');
    const txtScan = document.getElementById('scan-btn-text');
    const detailScan = document.getElementById('scan-progress-detail');
    if (!btnScan) return;

    btnScan.onclick = () => {
      if (this.isScanning) return;
      this.isScanning = true;

      const icon = document.getElementById('scan-icon');
      if (icon) icon.classList.add('animate-spin');
      txtScan.innerText = 'Scanning...';
      if (detailScan) {
        detailScan.innerText = 'Starting scan...';
        detailScan.classList.remove('hidden');
      }

      const scanUrl = window.API.resolveUrl(`/api/scan?t=${Date.now()}`);
      const es = new EventSource(scanUrl);

      es.onmessage = async (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.progress !== undefined) {
            txtScan.innerText = `Scanning... ${data.progress}%`;
          }
          if (data.message && detailScan) {
            detailScan.innerText = data.message;
          }
          if (data.progress === 100 || data.done) {
            es.close();
            this.isScanning = false;
            if (icon) icon.classList.remove('animate-spin');
            txtScan.innerText = 'Scan Complete';
            await this.loadServerData();
            setTimeout(() => {
              txtScan.innerText = 'Scan Library Now';
              if (detailScan) detailScan.classList.add('hidden');
            }, 2500);
          }
        } catch {
          // Ignore malformed SSE chunks
        }
      };

      es.onerror = async () => {
        es.close();
        this.isScanning = false;
        if (icon) icon.classList.remove('animate-spin');
        txtScan.innerText = 'Scan Finished';
        await this.loadServerData();
        setTimeout(() => {
          txtScan.innerText = 'Scan Library Now';
          if (detailScan) detailScan.classList.add('hidden');
        }, 2500);
      };
    };
  }

  bindResetButton() {
    const btnReset = document.getElementById('btn-reset-defaults');
    if (!btnReset) return;
    btnReset.onclick = () => {
      localStorage.removeItem('vidlock_server_ip');
      localStorage.removeItem('vidlock_auto_rotate');
      window.location.reload();
    };
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.settingsApp = new SettingsView();
});
