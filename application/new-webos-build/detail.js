// Media Details Screen Controller
class DetailView {
  constructor() {
    this.mediaId = new URLSearchParams(window.location.search).get('id');
    this.mediaItem = null;
    this.init();
  }

  async init() {
    lucide.createIcons();
    if (!this.mediaId) {
      window.location.href = 'index.html';
      return;
    }

    try {
      const feed = await window.API.getHomeFeed();
      const allMedia = feed.media || [];
      this.mediaItem = allMedia.find(m => String(m.id) === String(this.mediaId));

      if (!this.mediaItem) {
        document.getElementById('detail-title').innerText = "Title Not Found";
        return;
      }

      this.render();
      window.nav.scan();

      const btnPlay = document.getElementById('detail-btn-play');
      if (btnPlay) {
        const idx = window.nav.elements.indexOf(btnPlay);
        if (idx !== -1) window.nav.focus(idx);
      }
    } catch (err) {
      console.error(err);
    }
  }

  render() {
    const item = this.mediaItem;
    const bgImg = document.getElementById('detail-bg-img');
    const backdropSrc = item.backdrop ? window.API.resolveUrl(item.backdrop) : (item.poster ? window.API.resolveUrl(item.poster) : '');
    if (backdropSrc) {
      bgImg.src = backdropSrc;
    }

    document.getElementById('detail-title').innerText = item.title;
    document.getElementById('detail-overview').innerText = item.overview || "High-bitrate cinema streaming directly from your local home network.";
    document.getElementById('detail-type-badge').innerText = item.type === "show" ? "TV SERIES" : "4K ULTRA HD";
    document.getElementById('detail-year-badge').innerText = item.year || (item.release_date ? item.release_date.substring(0, 4) : "2024");

    const rawRating = item.rating ? item.rating.split('/')[0].trim() : "8.8";
    document.getElementById('detail-rating-badge').querySelector('span').innerText = !isNaN(parseFloat(rawRating)) ? parseFloat(rawRating).toFixed(1) : rawRating;
    document.getElementById('detail-genres-badge').innerText = item.genres ? item.genres.split(',').slice(0, 3).join(' • ') : "Drama • Thriller";

    // Play button links directly to player.html
    const btnPlay = document.getElementById('detail-btn-play');
    btnPlay.href = `player.html?id=${item.id}&title=${encodeURIComponent(item.title)}`;

    const btnFav = document.getElementById('detail-btn-fav');
    btnFav.onclick = async () => {
      await window.API.toggleFavorite(item.id, !item.is_favorite);
      item.is_favorite = !item.is_favorite;
      btnFav.classList.toggle('text-rose-500', item.is_favorite);
    };

    // Episodes list for TV shows
    if (item.type === "show") {
      window.API.getHomeFeed().then(feed => {
        const episodes = (feed.media || []).filter(m => m.type === "show" && m.title.toLowerCase() === item.title.toLowerCase())
          .sort((a, b) => (a.season - b.season) || (a.episode_start - b.episode_start));

        const epSection = document.getElementById('detail-episodes-section');
        const epList = document.getElementById('detail-episodes-list');
        const epCount = document.getElementById('detail-episodes-count');

        epCount.innerText = `${episodes.length} episodes`;
        epList.innerHTML = '';

        episodes.forEach(ep => {
          const epRow = document.createElement('a');
          epRow.href = `player.html?id=${ep.id}&title=${encodeURIComponent(ep.filename || ep.title)}`;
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
          epList.appendChild(epRow);
        });

        epSection.classList.remove('hidden');
        lucide.createIcons();
        window.nav.scan();
      });
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.detailApp = new DetailView();
});
