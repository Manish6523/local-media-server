// Spatial Navigation Engine for LG webOS TV Remote & D-pad
class SpatialNav {
  constructor() {
    this.focusIndex = 0;
    this.elements = [];
    this.onFocusChangeCallbacks = [];
    this.lastContentElement = null; // Remembers exact card position when entering sidebar
    this.initListeners();
  }

  scan() {
    // If a floating menu (e.g. player track/subtitle menu) is open, trap focus inside it
    const openMenu = document.getElementById('player-track-menu');
    const scopeRoot = (openMenu && !openMenu.classList.contains('hidden')) ? openMenu : document;

    // Only scan visible focusables
    this.elements = Array.from(scopeRoot.querySelectorAll('.focusable:not([disabled])'))
      .filter(el => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      });

    if (this.elements.length > 0 && !this.getCurrent()) {
      // Prefer focusing content (Hero button, first card, settings input, or any non-sidebar element) over sidebar on initial scan
      const defaultContentEl =
        document.getElementById('hero-btn-play') ||
        document.getElementById('detail-btn-play') ||
        document.querySelector('.media-card') ||
        document.getElementById('input-server-ip') ||
        this.elements.find(el => !el.closest('#sidebar-nav'));
      const preferredIdx = defaultContentEl ? this.elements.indexOf(defaultContentEl) : 0;
      this.focus(preferredIdx !== -1 ? preferredIdx : 0);
    }
  }

  getCurrent() {
    return document.querySelector('.focusable.focused');
  }

  focus(index) {
    if (index < 0 || index >= this.elements.length) return;
    if (document.activeElement && document.activeElement.tagName === 'INPUT' && document.activeElement !== this.elements[index]) {
      document.activeElement.blur();
    }
    document.querySelectorAll('.focusable.focused').forEach(el => el.classList.remove('focused'));
    const target = this.elements[index];
    if (target) {
      target.classList.add('focused');
      if (target.tagName === 'INPUT') {
        target.focus({ preventScroll: true });
      }
      this.focusIndex = index;
      this.onFocusChangeCallbacks.forEach(cb => cb(target));
      
      // Remember last focused element in content area (so Right from sidebar returns to it)
      if (!target.closest('#sidebar-nav')) {
        this.lastContentElement = target;
      }

      // Auto-expand sidebar when focused inside it
      const sidebar = document.getElementById('sidebar-nav');
      if (sidebar) {
        if (target.closest('#sidebar-nav')) {
          sidebar.classList.add('sidebar-expanded');
        } else {
          sidebar.classList.remove('sidebar-expanded');
        }
      }

      // Auto-scroll target into view (instant on webOS TV to avoid smooth-scroll frame drops)
      const sb = /Web0S|NetCast/i.test(navigator.userAgent) ? 'auto' : 'smooth';
      if (
        target.closest('#hero-stage') ||
        target.id === 'detail-btn-back' ||
        target.id === 'detail-btn-play' ||
        target.id === 'detail-btn-fav' ||
        target.id === 'detail-btn-trailer' ||
        target.id === 'input-server-ip'
      ) {
        window.scrollTo({ top: 0, behavior: sb });
      } else if (target.closest('#episodes-container') || target.closest('#movie-related-container')) {
        target.scrollIntoView({ behavior: sb, block: 'end', inline: 'center' });
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: sb });
      } else if (target.classList.contains('media-card')) {
        target.scrollIntoView({ behavior: sb, block: 'center', inline: 'center' });
      } else if (!target.closest('#sidebar-nav')) {
        target.scrollIntoView({ behavior: sb, block: 'nearest', inline: 'center' });
      }
    }
  }

  onFocusChange(cb) {
    this.onFocusChangeCallbacks.push(cb);
  }

  move(direction) {
    this.scan();
    const current = this.getCurrent();
    if (!current) {
      this.focus(0);
      return;
    }

    const rectMap = new Map();
    const getRect = (el) => {
      let r = rectMap.get(el);
      if (!r) {
        r = el.getBoundingClientRect();
        rectMap.set(el, r);
      }
      return r;
    };

    const curRect = getRect(current);
    const curCenter = {
      x: curRect.left + curRect.width / 2,
      y: curRect.top + curRect.height / 2
    };

    // If navigating vertically (UP / DOWN)
    if (direction === 'up' || direction === 'down') {
      const isDown = direction === 'down';
      const isCurrentInSidebar = current.closest('#sidebar-nav') !== null;

      // Season/Range pills sit on the right side of the header; pressing Down should land on the 1st episode card
      if (isDown && (current.classList.contains('season-tab') || current.closest('#episode-range-container'))) {
        const rangePill = current.classList.contains('season-tab')
          ? document.querySelector('#episode-range-container .focusable')
          : null;
        const firstEp = document.querySelector('#episodes-container .focusable');
        const targetEl = rangePill || firstEp;
        if (targetEl) {
          const idx = this.elements.indexOf(targetEl);
          if (idx !== -1) {
            this.focus(idx);
            return;
          }
        }
      }
      
      // 1. Gather candidates strictly in the SAME container zone (Sidebar stays in Sidebar; Content stays in Content)
      const candidates = this.elements.filter(el => {
        if (el === current) return false;
        const elInSidebar = el.closest('#sidebar-nav') !== null;
        if (isCurrentInSidebar !== elInSidebar) return false; // Prevent jumping between sidebar and content on Up/Down

        const r = getRect(el);
        const rCenterY = r.top + r.height / 2;
        return isDown ? (rCenterY > curCenter.y + 10) : (rCenterY < curCenter.y - 10);
      });

      if (candidates.length === 0) return;

      // 2. Find the closest vertical row level (min dy)
      let minRowDy = Infinity;
      candidates.forEach(el => {
        const r = getRect(el);
        const dy = Math.abs((r.top + r.height / 2) - curCenter.y);
        if (dy < minRowDy) minRowDy = dy;
      });

      // 3. Filter candidates belonging to that next immediate row (tight band so stacked menu items don't merge)
      const rowTolerance = current.closest('#player-track-menu, #fb-list') ? 16 : 36;
      const rowCandidates = candidates.filter(el => {
        const r = getRect(el);
        const dy = Math.abs((r.top + r.height / 2) - curCenter.y);
        return Math.abs(dy - minRowDy) < rowTolerance;
      });

      // 4. In that next row, pick the element closest horizontally (with dy tiebreaker)
      let bestEl = null;
      let bestScore = Infinity;
      rowCandidates.forEach(el => {
        const r = getRect(el);
        const elCenterX = r.left + r.width / 2;
        const dx = Math.abs(elCenterX - curCenter.x);
        const dy = Math.abs((r.top + r.height / 2) - curCenter.y);
        const score = dx + dy * 0.25;
        if (score < bestScore) {
          bestScore = score;
          bestEl = el;
        }
      });

      if (bestEl) {
        const idx = this.elements.indexOf(bestEl);
        this.focus(idx);
      }
      return;
    }

    // Horizontal navigation (LEFT / RIGHT)
    const isRight = direction === 'right';
    const isSidebarItem = current.closest('#sidebar-nav') !== null;

    // If on sidebar and pressing RIGHT -> restore the exact card you were on
    if (isSidebarItem && isRight) {
      let targetEl = null;

      // 1. Check if the card you left is still visible on screen
      if (this.lastContentElement && this.elements.includes(this.lastContentElement)) {
        targetEl = this.lastContentElement;
      }

      // 2. Fallback: find the card currently closest vertically to the sidebar button
      if (!targetEl) {
        let bestDy = Infinity;
        this.elements.forEach(el => {
          if (el.closest('#sidebar-nav')) return;
          const r = el.getBoundingClientRect();
          // Prefer cards that are in current viewport
          if (r.top >= -100 && r.bottom <= window.innerHeight + 100) {
            const dy = Math.abs((r.top + r.height / 2) - curCenter.y);
            if (dy < bestDy) {
              bestDy = dy;
              targetEl = el;
            }
          }
        });
      }

      // 3. Fallback to any content card or hero button
      if (!targetEl) {
        targetEl = document.querySelector('.media-card') || document.getElementById('hero-btn-play');
      }

      if (targetEl) {
        const idx = this.elements.indexOf(targetEl);
        if (idx !== -1) {
          this.focus(idx);
          return;
        }
      }
    }

    let bestEl = null;
    let bestDist = Infinity;

    this.elements.forEach(el => {
      if (el === current || el.closest('#sidebar-nav')) return;
      const r = el.getBoundingClientRect();
      const rCenterX = r.left + r.width / 2;
      const rCenterY = r.top + r.height / 2;

      const dx = rCenterX - curCenter.x;
      const dy = rCenterY - curCenter.y;

      // Must actually share vertical band (prevents tall poster cards from jumping to filter pills above)
      const verticalOverlap = Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top);
      const isSameRow = verticalOverlap > 4 || Math.abs(dy) < Math.min(curRect.height, r.height) * 0.5;
      const inDirection = isRight ? (dx > 10) : (dx < -10);

      if (isSameRow && inDirection) {
        const dist = Math.abs(dx) + Math.abs(dy) * 0.5;
        if (dist < bestDist) {
          bestDist = dist;
          bestEl = el;
        }
      }
    });

    // Multi-column dashboard fallback (e.g. settings.html 2-column layout):
    // If no same-row element exists, look for the closest element in the adjacent column
    if (!bestEl && current.closest('#settings-grid')) {
      let bestColScore = Infinity;
      this.elements.forEach(el => {
        if (el === current || el.closest('#sidebar-nav')) return;
        const r = el.getBoundingClientRect();
        const rCenterX = r.left + r.width / 2;
        const rCenterY = r.top + r.height / 2;
        const dx = rCenterX - curCenter.x;
        const dy = rCenterY - curCenter.y;
        const isOtherColumn = isRight ? (r.left > curRect.right - 10) : (r.right < curRect.left + 10);
        if (isOtherColumn) {
          const score = Math.abs(dy) * 2 + Math.abs(dx) * 0.3;
          if (score < bestColScore) {
            bestColScore = score;
            bestEl = el;
          }
        }
      });
    }

    // If still nothing to the left in content -> open and focus the active sidebar nav pill
    if (!bestEl && !isSidebarItem && !isRight) {
      const activeNavPill = document.querySelector('#sidebar-nav .nav-pill.active-tab') || document.querySelector('#sidebar-nav .nav-pill');
      if (activeNavPill) {
        const idx = this.elements.indexOf(activeNavPill);
        if (idx !== -1) {
          this.focus(idx);
          return;
        }
      }
    }

    if (bestEl) {
      const idx = this.elements.indexOf(bestEl);
      this.focus(idx);
    }
  }

  initListeners() {
    window.addEventListener('keydown', (e) => {
      const keyCode = e.keyCode;
      const key = e.key;

      // LG webOS & D-Pad Arrow Keys
      if (key === 'ArrowUp' || keyCode === 38) {
        e.preventDefault();
        this.move('up');
      } else if (key === 'ArrowDown' || keyCode === 40) {
        e.preventDefault();
        this.move('down');
      } else if (key === 'ArrowLeft' || keyCode === 37) {
        e.preventDefault();
        this.move('left');
      } else if (key === 'ArrowRight' || keyCode === 39) {
        e.preventDefault();
        this.move('right');
      } else if (key === 'Enter' || keyCode === 13) {
        e.preventDefault();
        const cur = this.getCurrent();
        if (cur) cur.click();
      } else if (key === 'Escape' || key === 'XF86Back' || keyCode === 461 || (key === 'Backspace' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA')) {
        e.preventDefault();
        if (window.onTVBack) window.onTVBack();
      }
    });

    // LG Magic Remote Pointer hover support
    document.addEventListener('mouseover', (e) => {
      const target = e.target.closest('.focusable');
      if (target && !target.classList.contains('focused')) {
        this.scan();
        const idx = this.elements.indexOf(target);
        if (idx !== -1) this.focus(idx);
      }
    });
  }
}

window.nav = new SpatialNav();
