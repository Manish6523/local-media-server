// VidLock webOS API Client
const DEFAULT_SERVER_URL = 'http://10.253.193.203:2886';

const API = {
  DEFAULT_SERVER_URL,
  serverUrl: localStorage.getItem('vidlock_server_ip') || (window.location.port === '2886' ? window.location.origin : DEFAULT_SERVER_URL),
  timeoutMs: window.VIDLOCK_TIMEOUT_MS || 20000,

  setServerUrl(url) {
    this.serverUrl = url.replace(/\/+$/, '');
    localStorage.setItem('vidlock_server_ip', this.serverUrl);
  },

  /** Server address without the scheme, for labels. */
  hostLabel() {
    return this.serverUrl.replace(/^https?:\/\//, '');
  },

  resolveUrl(path) {
    if (!path) return '';
    if (path.startsWith('http://') || path.startsWith('https://')) return path;
    return `${this.serverUrl}${path.startsWith('/') ? '' : '/'}${path}`;
  },

  /** The token this TV got when it was paired with its server, or null. */
  tvToken() {
    try { return localStorage.getItem('vidlock_tv_token') || null; } catch (e) { return null; }
  },

  setTvToken(token) {
    try {
      if (token) localStorage.setItem('vidlock_tv_token', token);
      else localStorage.removeItem('vidlock_tv_token');
    } catch (e) { /* storage unavailable */ }
  },

  /**
   * Headers every fetch or XHR to the server carries: the server answers the TV app's origin ("null" or file://)
   * only with its pairing token. Anything outside this file that requests the server goes through this.
   */
  tvHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const token = this.tvToken();
    if (token) headers['X-Vidlock-TV'] = token;
    return headers;
  },

  /** Whether a URL is on the server this TV is paired with (only those get the token). */
  isServerUrl(url) {
    return typeof url === 'string' && (url === this.serverUrl || url.indexOf(`${this.serverUrl}/`) === 0);
  },

  /** The server no longer knows this TV: forget the token and show the pairing screen. */
  pairingLost() {
    this.setTvToken(null);
    const page = window.location.pathname.split('/').pop() || 'index.html';
    if (page === 'settings.html') {
      if (window.location.hash !== '#pair') window.location.hash = 'pair';
      if (window.settingsApp && window.settingsApp.openPairing) window.settingsApp.openPairing();
    } else {
      window.location.replace('settings.html#pair');
    }
  },

  /** fetch + body read that fails instead of waiting forever on an unreachable server. */
  async request(url, options, read, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || this.timeoutMs);
    try {
      const opts = Object.assign({ cache: 'no-store', signal: ctrl.signal }, options);
      if (this.isServerUrl(url)) opts.headers = this.tvHeaders(opts.headers);
      const res = await fetch(url, opts);
      if (res.status === 403 && this.isServerUrl(url)) {
        const body = await res.clone().json().catch(() => null);
        if (body && body.error === 'pair') this.pairingLost();
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await read(res);
    } finally {
      clearTimeout(timer);
    }
  },

  /** `{ ok, paired }` from a server (by default this TV's), or a rejection when it cannot be reached. */
  pairStatus(baseUrl, timeoutMs) {
    const base = (baseUrl || this.serverUrl).replace(/\/+$/, '');
    return this.request(`${base}/api/tv-pair/status?t=${Date.now()}`, {}, res => res.json(), timeoutMs);
  },

  /**
   * Pairs this TV with the server at `baseUrl` using the code shown on the PC. Resolves `{ token, id }`;
   * rejects with `HTTP 403` for a wrong or expired code, anything else when the server cannot be reached.
   */
  pair(baseUrl, code, name) {
    const base = baseUrl.replace(/\/+$/, '');
    return this.request(`${base}/api/tv-pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name })
    }, res => res.json());
  },

  get(endpoint) {
    return this.request(this.resolveUrl(endpoint), {}, res => res.json());
  },

  getText(endpoint) {
    return this.request(this.resolveUrl(endpoint), {}, res => res.text());
  },

  send(method, endpoint, body, options, timeoutMs) {
    return this.request(this.resolveUrl(endpoint), Object.assign({
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, options), res => res.json(), timeoutMs);
  },

  post(endpoint, body) {
    return this.send('POST', endpoint, body, {}, this.timeoutMs * 3);
  },

  put(endpoint, body, options) {
    return this.send('PUT', endpoint, body, options);
  },

  /** The library. Rejects when the server cannot be reached, so pages can say so. */
  async getMedia() {
    const media = await this.get(`/api/media?t=${Date.now()}`);
    if (!Array.isArray(media)) throw new Error('Unexpected library response');
    return media;
  },

  async getHomeFeed() {
    const now = Date.now();
    const optional = endpoint => this.get(endpoint).then(list => (Array.isArray(list) ? list : [])).catch(() => []);
    const [media, continueWatching, favorites] = await Promise.all([
      this.getMedia(),
      optional(`/api/continue-watching?t=${now}`),
      optional(`/api/favorites?t=${now}`)
    ]);
    return { media, continueWatching, favorites };
  },

  getMediaInfo(id) {
    return this.get(`/api/media-info?id=${encodeURIComponent(id)}`);
  },

  getConfig() {
    return this.get(`/api/config?t=${Date.now()}`);
  },

  getEpisodeThumbnail(id) {
    return this.get(`/api/episode-thumbnail?id=${encodeURIComponent(id)}`);
  },

  getStreamUrl(id) {
    return this.resolveUrl(`/api/stream?id=${encodeURIComponent(id)}`);
  },

  getSubtitles(id) {
    return this.get(`/api/subtitles?id=${encodeURIComponent(id)}`);
  },

  getAudioTracks(id) {
    return this.get(`/api/audio-tracks?id=${encodeURIComponent(id)}`);
  },

  /** `keepalive` lets the request outlive the page; use it only while the page is being torn down. */
  saveProgress(id, currentTime, duration, keepalive = false) {
    return this.put('/api/watch-progress', { id, currentTime, duration }, { keepalive }).catch(() => {});
  },

  /** The library scan's event stream. EventSource cannot send headers, so the token goes in the query. */
  scanUrl() {
    const token = this.tvToken();
    return this.resolveUrl(`/api/scan?t=${Date.now()}${token ? `&tv=${encodeURIComponent(token)}` : ''}`);
  },

  toggleFavorite(id, isFavorite) {
    return this.put('/api/toggle-favorite', { id, isFavorite });
  }
};

window.API = API;
