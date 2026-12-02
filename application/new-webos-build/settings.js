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
    window.onTVBack = () => this.closePairing() || this.closeFolderBrowser();

    this.bindPairing();
    if (!window.API.tvToken() || window.location.hash === '#pair') this.openPairing();
    window.addEventListener('hashchange', () => {
      if (window.location.hash === '#pair') this.openPairing();
    });

    this.bindServerControls();
    this.bindPreferenceToggles();
    this.bindFolderBrowser();
    this.bindScanButton();
    this.bindResetButton();

    await this.loadServerData();

    window.nav.scan();
    if (this.pairingOpen()) return;
    const firstFocus = document.getElementById('input-server-ip');
    if (firstFocus) {
      const idx = window.nav.elements.indexOf(firstFocus);
      if (idx !== -1) window.nav.focus(idx);
    }
  }

  pairingOpen() {
    const screen = document.getElementById('pair-screen');
    return Boolean(screen) && !screen.classList.contains('hidden');
  }

  /** The "Pair with your server" screen. Without a token it cannot be closed: nothing else works unpaired. */
  openPairing() {
    const screen = document.getElementById('pair-screen');
    if (!screen) return;
    const wasOpen = this.pairingOpen();
    screen.classList.remove('hidden');
    document.getElementById('pair-cancel').classList.toggle('hidden', !window.API.tvToken());
    if (wasOpen) return;
    document.getElementById('pair-server-ip').value = window.API.serverUrl;
    document.getElementById('pair-name').value = localStorage.getItem('vidlock_tv_name') || 'TV';
    document.getElementById('pair-msg').textContent = '';
    this.pairCode.clear();
    this.pairCode.focus();
  }

  /** Back on the pairing screen: closes it only when this TV is paired. True when Back was used here. */
  closePairing() {
    if (!this.pairingOpen()) return false;
    if (!window.API.tvToken()) return true;
    document.getElementById('pair-screen').classList.add('hidden');
    if (window.location.hash === '#pair') history.replaceState(null, '', window.location.pathname + window.location.search);
    window.nav.scan();
    window.nav.focusElement(document.getElementById('btn-open-pair'));
    return true;
  }

  bindPairing() {
    const msg = document.getElementById('pair-msg');
    const submit = () => this.submitPairing();
    this.pairCode = window.UI.codeCells(document.getElementById('pair-code'), submit);
    document.getElementById('pair-submit').onclick = submit;
    document.getElementById('pair-cancel').onclick = () => this.closePairing();
    document.getElementById('btn-open-pair').onclick = () => {
      msg.textContent = '';
      this.openPairing();
    };
    this.renderPairState();
  }

  renderPairState() {
    const label = document.getElementById('pair-state');
    if (label) label.innerText = window.API.tvToken() ? 'Paired with this server' : 'Not paired';
  }

  async submitPairing() {
    if (this.pairing) return;
    const msg = document.getElementById('pair-msg');
    const code = this.pairCode.value();
    const url = document.getElementById('pair-server-ip').value.trim().replace(/\/+$/, '');
    const name = document.getElementById('pair-name').value.trim() || 'TV';
    if (code.length !== 6) {
      msg.textContent = 'Enter the 6 characters shown on the PC';
      return;
    }
    if (!url) {
      msg.textContent = 'Cannot reach the server';
      return;
    }
    this.pairing = true;
    msg.textContent = 'Pairing...';
    try {
      const paired = await window.API.pair(url, code, name);
      if (!paired || typeof paired.token !== 'string') throw new Error('Unexpected answer');
      window.API.setServerUrl(url);
      window.API.setTvToken(paired.token);
      localStorage.setItem('vidlock_tv_name', name);
      this.saveServerPreset(url);
      msg.textContent = 'Paired';
      window.location.href = 'index.html';
    } catch (err) {
      msg.textContent = err && err.message === 'HTTP 403'
        ? 'Wrong or expired code — make a new one on the PC'
        : 'Cannot reach the server';
      this.pairCode.clear();
      this.pairCode.focus();
    } finally {
      this.pairing = false;
    }
  }

  /** Handles the remote Back key; false lets the default navigation happen. */
  closeFolderBrowser() {
    const panel = document.getElementById('folder-browser-panel');
    if (panel.classList.contains('hidden')) return false;
    panel.classList.add('hidden');
    window.nav.scan();
    window.nav.focusElement(document.getElementById('btn-toggle-folder-browser'));
    return true;
  }

  setConnectionBadge(ok, text) {
    const dot = document.getElementById('conn-dot');
    const label = document.getElementById('conn-text');
    if (dot) {
      dot.className = `w-2 h-2 rounded-full ${ok ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-rose-400'}`;
    }
    window.Sidebar.setStatus(ok);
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
        const gpu = sysInfo.gpu || {};
        document.getElementById('sys-gpu').innerText = gpu.label || 'CPU Software';
        document.getElementById('sys-encoder').innerText = gpu.encoder || 'libx264';
        document.getElementById('sys-version').innerText = `v${sysInfo.version || '0.1.0'}`;
      }

      // Drive letters only exist on a Windows host
      ['fb-btn-drive-c', 'fb-btn-drive-d'].forEach(id => {
        document.getElementById(id).classList.toggle('hidden', !(sysInfo && sysInfo.platform === 'win32'));
      });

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

  getSavedServers() {
    const defaults = [window.API.DEFAULT_SERVER_URL, 'http://localhost:2886'];
    try {
      const raw = JSON.parse(localStorage.getItem('vidlock_saved_servers') || '[]');
      const merged = [...defaults];
      if (Array.isArray(raw)) {
        raw.forEach(u => {
          const clean = String(u || '').trim().replace(/\/+$/, '');
          if (clean && !merged.includes(clean)) merged.push(clean);
        });
      }
      if (window.API.serverUrl && !merged.includes(window.API.serverUrl)) {
        merged.push(window.API.serverUrl);
      }
      return merged;
    } catch {
      return defaults;
    }
  }

  saveServerPreset(url) {
    const clean = url.trim().replace(/\/+$/, '');
    if (!clean) return;
    const list = this.getSavedServers();
    if (!list.includes(clean)) {
      list.push(clean);
    }
    localStorage.setItem('vidlock_saved_servers', JSON.stringify(list));
    this.renderServerPresets();
  }

  renderServerPresets() {
    const container = document.getElementById('presets-container');
    const inputIp = document.getElementById('input-server-ip');
    const statusMsg = document.getElementById('server-status-msg');
    if (!container) return;

    const servers = this.getSavedServers();
    container.innerHTML = '<span class="text-xs text-white/50 mr-1">Presets:</span>';

    servers.forEach(url => {
      const btn = document.createElement('button');
      const isCurrent = url === window.API.serverUrl;
      btn.className = `btn-preset focusable px-3.5 py-2 rounded-full text-xs font-mono transition-all ${
        isCurrent
          ? 'bg-white/25 border border-white/50 text-white font-semibold'
          : 'apple-glass text-white/85 hover:text-white'
      }`;
      const host = url.replace(/^https?:\/\//, '');
      btn.innerText = url === window.API.DEFAULT_SERVER_URL ? `Wi-Fi (${host.split(':')[0]})` : host;
      btn.onclick = () => {
        if (inputIp) inputIp.value = url;
        if (statusMsg) statusMsg.innerText = 'Preset selected — click Test or Save';
      };
      container.appendChild(btn);
    });

    if (window.nav) window.nav.scan();
  }

  bindServerControls() {
    const inputIp = document.getElementById('input-server-ip');
    const btnAuto = document.getElementById('btn-auto-detect');
    const btnTest = document.getElementById('btn-test-connection');
    const btnSave = document.getElementById('btn-save-server');
    const statusMsg = document.getElementById('server-status-msg');

    this.renderServerPresets();

    if (btnAuto) {
      btnAuto.onclick = () => this.autoDetectServer();
    }

    if (btnTest) {
      btnTest.onclick = async () => {
        const testUrl = inputIp.value.trim().replace(/\/+$/, '');
        statusMsg.innerText = 'Testing connection...';
        const t0 = performance.now();
        try {
          const status = await window.API.pairStatus(testUrl);
          const ms = Math.round(performance.now() - t0);
          const paired = status && status.paired && testUrl === window.API.serverUrl;
          statusMsg.innerText = `✓ Connected (${ms}ms)${paired ? '' : ' · not paired'}`;
        } catch (err) {
          statusMsg.innerText = /^HTTP /.test(err.message) ? `✗ ${err.message}` : '✗ Could not reach server';
        }
      };
    }

    if (btnSave) {
      btnSave.onclick = async () => {
        const newUrl = inputIp.value.trim().replace(/\/+$/, '');
        if (!newUrl) return;
        window.API.setServerUrl(newUrl);
        this.saveServerPreset(newUrl);
        window.Sidebar.updateServerLabel();
        statusMsg.innerText = 'Saved! Reloading server info...';
        await this.loadServerData();
        statusMsg.innerText = '✓ Connected and saved';
      };
    }
  }

  async getLocalSubnetPrefix() {
    // 1. Try WebRTC local ICE candidate (works on many webOS/Chromium builds)
    try {
      const rtcIp = await new Promise((resolve) => {
        const pc = new RTCPeerConnection({ iceServers: [] });
        pc.createDataChannel('');
        const timer = setTimeout(() => { pc.close(); resolve(null); }, 700);
        pc.onicecandidate = (e) => {
          if (!e || !e.candidate || !e.candidate.candidate) return;
          const m = e.candidate.candidate.match(/(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}/);
          if (m && !m[0].startsWith('127.')) {
            clearTimeout(timer);
            pc.close();
            resolve(m[1]);
          }
        };
        pc.createOffer().then(o => pc.setLocalDescription(o)).catch(() => resolve(null));
      });
      if (rtcIp) return rtcIp;
    } catch { /* ignore */ }

    // 2. Fallback to current page hostname or current saved server IPv4
    const candidates = [window.location.hostname, window.API.serverUrl];
    for (const c of candidates) {
      const m = String(c || '').match(/(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}/);
      if (m && !m[0].startsWith('127.')) return m[1];
    }
    return null;
  }

  async probeServer(baseUrl, timeoutMs = 450) {
    try {
      const data = await window.API.pairStatus(baseUrl, timeoutMs);
      return data && data.ok === true ? baseUrl : null;
    } catch {
      return null;
    }
  }

  async autoDetectServer() {
    if (this.isDetecting) return;
    this.isDetecting = true;

    const inputIp = document.getElementById('input-server-ip');
    const statusMsg = document.getElementById('server-status-msg');
    const btnText = document.getElementById('auto-detect-text');
    if (btnText) btnText.innerText = 'Scanning Wi-Fi...';
    if (statusMsg) statusMsg.innerText = 'Searching local network on port 2886...';

    try {
      // 1. Check fast known hosts first
      const fastHosts = [
        window.location.port === '2886' ? window.location.origin : null,
        ...this.getSavedServers(),
        'http://localhost:2886'
      ].filter(Boolean);

      for (const h of [...new Set(fastHosts)]) {
        const found = await this.probeServer(h, 600);
        if (found) {
          if (inputIp) inputIp.value = found;
          window.API.setServerUrl(found);
          this.saveServerPreset(found);
          window.Sidebar.updateServerLabel();
          await this.loadServerData();
          if (statusMsg) statusMsg.innerText = `✓ Auto-detected ${found}`;
          return;
        }
      }

      // 2. Scan active Wi-Fi subnet (or common home subnets)
      const detectedPrefix = await this.getLocalSubnetPrefix();
      const prefixes = detectedPrefix
        ? [detectedPrefix]
        : ['192.168.1', '192.168.0', '192.168.29', '10.0.0'];

      for (const prefix of prefixes) {
        if (statusMsg) statusMsg.innerText = `Scanning ${prefix}.x:2886...`;
        const ips = Array.from({ length: 254 }, (_, i) => `http://${prefix}.${i + 1}:2886`);
        for (let i = 0; i < ips.length; i += 32) {
          const batch = ips.slice(i, i + 32);
          const results = await Promise.all(batch.map(u => this.probeServer(u, 450)));
          const hit = results.find(Boolean);
          if (hit) {
            if (inputIp) inputIp.value = hit;
            window.API.setServerUrl(hit);
            this.saveServerPreset(hit);
            window.Sidebar.updateServerLabel();
            await this.loadServerData();
            if (statusMsg) statusMsg.innerText = `✓ Found server at ${hit}`;
            return;
          }
        }
      }

      if (statusMsg) statusMsg.innerText = '✗ No VidLock server found on Wi-Fi';
    } finally {
      this.isDetecting = false;
      if (btnText) btnText.innerText = 'Auto-Detect';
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
        <span class="text-xs font-mono text-white/85 truncate">${window.UI.escape(folderPath)}</span>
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
          btn.innerHTML = `<i data-lucide="folder" class="w-3.5 h-3.5 text-amber-300 shrink-0"></i><span class="truncate font-mono">${window.UI.escape(folder.name)}</span>`;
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

      const es = new EventSource(window.API.scanUrl());
      let finished = false;

      const finish = async (buttonText, detailText) => {
        if (finished) return;
        finished = true;
        es.close();
        this.isScanning = false;
        if (icon) icon.classList.remove('animate-spin');
        txtScan.innerText = buttonText;
        if (detailScan && detailText) detailScan.innerText = detailText;
        await this.loadServerData();
        setTimeout(() => {
          if (this.isScanning) return;
          txtScan.innerText = 'Scan Library Now';
          if (detailScan) detailScan.classList.add('hidden');
        }, 2500);
      };

      es.onmessage = (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return; // Ignore malformed SSE chunks
        }
        if (data.error) {
          finish('Scan Failed', String(data.error));
          return;
        }
        if (data.progress !== undefined) {
          txtScan.innerText = `Scanning... ${data.progress}%`;
        }
        if (data.message && detailScan) {
          detailScan.innerText = data.message;
        }
        if (data.progress === 100 || data.done) finish('Scan Complete');
      };

      // The server reports completion before closing, so an error here means the scan was cut off
      es.onerror = () => finish('Scan Failed', 'Lost connection to the server during the scan');
    };
  }

  bindResetButton() {
    const btnReset = document.getElementById('btn-reset-defaults');
    if (!btnReset) return;
    btnReset.onclick = () => {
      Object.keys(localStorage)
        // Preferences only: the pairing with the server stays.
        .filter(key => key.indexOf('vidlock_') === 0 && key !== 'vidlock_tv_token')
        .forEach(key => localStorage.removeItem(key));
      window.location.reload();
    };
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.settingsApp = new SettingsView();
});
