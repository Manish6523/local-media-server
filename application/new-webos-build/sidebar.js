// Renders the navigation sidebar into <aside id="sidebar-nav" data-active="..."> and keeps the
// server status dot honest.
(function () {
  const aside = document.getElementById('sidebar-nav');
  if (!aside) return;

  const links = [
    ['home', 'index.html', 'home', 'Home'],
    ['search', 'search.html', 'search', 'Search'],
    ['movies', 'movies.html', 'film', 'Movies'],
    ['series', 'series.html', 'tv', 'Series'],
    ['favorites', 'favorites.html', 'heart', 'Favorites'],
    ['settings', 'settings.html', 'sliders-horizontal', 'Settings']
  ];
  const label = 'sidebar-label whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity duration-300';
  const pill = 'nav-pill focusable flex items-center gap-4 px-3.5 rounded-2xl text-xs font-semibold text-white/80 w-full overflow-hidden transition-all duration-300';

  aside.className = 'fixed top-0 bottom-0 left-0 z-40 flex flex-col justify-between py-8 px-4 transition-all duration-300 w-20 hover:w-64 group bg-gradient-to-r from-black/90 via-black/60 to-transparent backdrop-blur-md';
  aside.innerHTML = `
    <div class="flex items-center gap-4 pl-0.5">
      <div class="w-11 h-11 rounded-2xl bg-white/10 border border-white/20 p-2 flex items-center justify-center shadow-lg shrink-0 overflow-hidden">
        <img src="icon.png" alt="VidLock" class="w-full h-full object-contain">
      </div>
      <span class="font-display text-xl font-bold tracking-tight text-white ${label}">VidLock</span>
    </div>
    <nav class="flex flex-col gap-3 w-full">
      ${links.map(([key, href, icon, text]) => `
        <a ${key === 'settings' ? 'id="btn-settings"' : ''} href="${href}" title="${text}"
          class="${pill} py-3${key === aside.dataset.active ? ' active-tab' : ''}">
          <i data-lucide="${icon}" class="w-5 h-5 shrink-0"></i>
          <span class="${label}">${text}</span>
        </a>`).join('')}
    </nav>
    <div class="flex flex-col gap-2.5 w-full">
      <button id="btn-refresh" class="${pill} py-2.5" title="Refresh App">
        <i data-lucide="rotate-cw" class="w-5 h-5 shrink-0"></i>
        <span class="${label}">Refresh</span>
      </button>
      <a id="btn-server-pill" href="settings.html" title="Host Server Connection"
        class="focusable flex items-center gap-4 px-3.5 py-2.5 rounded-2xl text-[11px] font-mono-tag text-white/80 w-full overflow-hidden transition-all duration-300 hover:text-white">
        <div class="w-5 h-5 flex items-center justify-center shrink-0">
          <span id="sidebar-status-dot" class="w-2.5 h-2.5 rounded-full bg-amber-400"></span>
        </div>
        <span id="label-server-ip" class="${label} truncate"></span>
      </a>
    </div>
  `;
  document.getElementById('btn-refresh').onclick = () => window.location.reload();

  window.Sidebar = {
    updateServerLabel() {
      document.getElementById('label-server-ip').innerText = window.API.hostLabel();
    },
    setStatus(online) {
      document.getElementById('sidebar-status-dot').className = `w-2.5 h-2.5 rounded-full ${
        online ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,1)]' : 'bg-rose-400'
      }`;
    }
  };
  window.Sidebar.updateServerLabel();
  window.API.get('/api/system-info')
    .then(() => window.Sidebar.setStatus(true))
    .catch(() => window.Sidebar.setStatus(false));
})();
