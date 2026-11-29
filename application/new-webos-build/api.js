// VidLock webOS API Client with Full Endpoint Contract
const API = {
  serverUrl: localStorage.getItem('vidlock_server_ip') || (window.location.port === '2886' ? window.location.origin : 'http://10.253.193.203:2886'),

  setServerUrl(url) {
    this.serverUrl = url.replace(/\/+$/, '');
    localStorage.setItem('vidlock_server_ip', this.serverUrl);
  },

  resolveUrl(path) {
    if (!path) return '';
    if (path.startsWith('http://') || path.startsWith('https://')) return path;
    return `${this.serverUrl}${path.startsWith('/') ? '' : '/'}${path}`;
  },

  async get(endpoint) {
    const url = `${this.serverUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async post(endpoint, body) {
    const url = `${this.serverUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async put(endpoint, body) {
    const url = `${this.serverUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },

  async getHomeFeed() {
    const now = Date.now();
    try {
      const [media, continueWatching, recentlyAdded, favorites] = await Promise.all([
        this.get(`/api/media?includeOffline=true&t=${now}`).catch(() => []),
        this.get(`/api/continue-watching?t=${now}`).catch(() => []),
        this.get(`/api/recently-added?t=${now}`).catch(() => []),
        this.get(`/api/favorites?limit=10&t=${now}`).catch(() => [])
      ]);
      return {
        media: Array.isArray(media) ? media : [],
        continueWatching: Array.isArray(continueWatching) ? continueWatching : [],
        recentlyAdded: Array.isArray(recentlyAdded) ? recentlyAdded : [],
        favorites: Array.isArray(favorites) ? favorites : []
      };
    } catch {
      return { media: [], continueWatching: [], recentlyAdded: [], favorites: [] };
    }
  },

  async getMediaInfo(id) {
    return this.get(`/api/media-info?id=${id}`);
  },

  async getConfig() {
    return this.get(`/api/config?t=${Date.now()}`);
  },

  async getMediaByType(type) {
    return this.get(`/api/media?type=${encodeURIComponent(type)}&includeOffline=true&t=${Date.now()}`);
  },

  async getOnlineDetails(imdbId, type) {
    return this.get(`/api/online-details?imdb=${encodeURIComponent(imdbId)}&type=${encodeURIComponent(type)}`);
  },

  async getShowEpisodes(imdbId) {
    return this.get(`/api/shows/${encodeURIComponent(imdbId)}/episodes`);
  },

  async getEpisodeThumbnail(id) {
    return this.get(`/api/episode-thumbnail?id=${id}`);
  },

  async playOnPc(mediaId, player = 'default', startTime = null) {
    const payload = { mediaId, player };
    if (startTime !== null && startTime !== undefined) payload.startTime = startTime;
    return this.post('/api/play-local', payload);
  },

  getStreamUrl(id) {
    return this.resolveUrl(`/api/stream?id=${id}`);
  },

  async getSubtitles(id) {
    return this.get(`/api/subtitles?id=${id}`);
  },

  async getAudioTracks(id) {
    return this.get(`/api/audio-tracks?id=${id}`);
  },

  async saveProgress(id, currentTime, duration) {
    return this.put('/api/watch-progress', { id, currentTime, duration }).catch(() => {});
  },

  async toggleFavorite(id, isFavorite) {
    return this.put('/api/toggle-favorite', { id, isFavorite });
  },

  async search(query) {
    return this.get(`/api/search?q=${encodeURIComponent(query)}`);
  }
};

window.API = API;
