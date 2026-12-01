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

  /** fetch + body read that fails instead of waiting forever on an unreachable server. */
  async request(url, options, read, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || this.timeoutMs);
    try {
      const res = await fetch(url, Object.assign({ cache: 'no-store', signal: ctrl.signal }, options));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await read(res);
    } finally {
      clearTimeout(timer);
    }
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

  toggleFavorite(id, isFavorite) {
    return this.put('/api/toggle-favorite', { id, isFavorite });
  }
};

window.API = API;
