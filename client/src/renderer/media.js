"use strict";
/**
 * Lock-screen "Now playing" carousel.
 *
 * Visual structure follows LineageOS 22.2 / Android 15 MediaControlPanel:
 *   - 184 dp card with 28 dp corners, full-bleed artwork and MediaPlayer scrim
 *   - MD3 music-note app glyph, 16sp title / 14sp artist, 12dp skip icons
 *   - 48 dp accent play/pause button above prev / squiggly seek bar / next
 *   - a static "这台电脑" output chip (SMTC has no output-switch equivalent)
 *   - multiple SMTC sessions become pages with the SystemUI page indicator
 *   - card colours come from the album artwork's Monet scheme
 *
 * All timeline fields are optional.  A session without a reported duration
 * hides the progress bar; a session with a duration but no seek capability
 * keeps the squiggly bar and thumb but rejects drags.  Drag handling follows
 * the pointer directly and only touches transform / clip-path while moving.
 */
(() => {
  const api = window.ILock;
  const root = document.getElementById("lock-root");
  const widget = document.getElementById("widget-media");
  const viewport = document.getElementById("media-viewport");
  const track = document.getElementById("media-track");
  const pages = document.getElementById("media-pages");
  if (!api || !api.media || !root || !widget || !viewport || !track || !pages) return;

  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const monet = window.ILockMonet;
  const PAGE_ICON = {
    play: '<svg class="mp-ic mp-ic-play" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><g transform="translate(12 12.125)"><path d="M-5.62 7 C-4.75 7 -4.44 6.37 -4.44 6.37 L6 -0.12 C6.7 -0.55 6.7 -0.7 6 -1.03 L-4.44 -7 C-4.75 -7 -4.9 -7 -5.62 -7 C-6.2 -7 -6 -6.4 -6 -6.4 L-6 6.4 C-6 6.4 -6.2 7 -5.62 7 Z" fill="currentColor"/></g></svg>',
    pause: '<svg class="mp-ic mp-ic-pause" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><g transform="translate(12 12.125)"><path d="M-6 7 L-2 7 L-2 -7 L-6 -7 Z M2 7 L6 7 L6 -7 L2 -7 Z" fill="currentColor"/></g></svg>',
    prev: '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M0 0H2V12H0V0ZM3.5 6L12 12V0L3.5 6ZM6.97 6L10 8.14V3.86L6.97 6Z" fill="currentColor" fill-rule="evenodd"/></svg>',
    next: '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M0 12L8.5 6L0 0V12ZM2 3.86L5.03 6L2 8.14V3.86ZM12 0H10V12H12V0Z" fill="currentColor" fill-rule="evenodd"/></svg>',
    note: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z" fill="currentColor"/></svg>',
    devices: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M20 4H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h4v2h3v-4H4V6h16v1h2V6a2 2 0 0 0-2-2z" fill="currentColor"/><path d="M21 8h-7a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1zm-3.5 1.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm0 10.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z" fill="currentColor"/></svg>',
  };

  const state = {
    sessions: [],
    currentId: null,
    cards: new Map(),
    pageButtons: [],
    activeId: null,
    userSelected: false,
    initialised: false,
    pageWidth: 0,
    scrollRaf: 0,
    touchActive: false,
    drag: null,
    paletteCache: new Map(),
  };

  function icon(name, label) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "media-skip media-" + name;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.innerHTML = PAGE_ICON[name];
    return button;
  }

  function createCard() {
    const card = document.createElement("article");
    card.className = "media-card";
    card.setAttribute("aria-roledescription", "正在播放");

    const art = document.createElement("div");
    art.className = "media-art";
    art.setAttribute("aria-hidden", "true");
    const artA = document.createElement("img");
    artA.className = "media-art-img";
    artA.alt = "";
    artA.draggable = false;
    const artB = document.createElement("img");
    artB.className = "media-art-img";
    artB.alt = "";
    artB.draggable = false;
    art.append(artA, artB);

    const scrim = document.createElement("div");
    scrim.className = "media-scrim";
    scrim.setAttribute("aria-hidden", "true");

    const app = document.createElement("div");
    app.className = "media-app";
    app.setAttribute("aria-hidden", "true");
    const appTile = document.createElement("span");
    appTile.className = "media-app-tile";
    app.append(appTile);

    // SMTC does not expose the source app's icon or an output-switch action.
    // Keep the AOSP slot with a generic music-note glyph, and show the device
    // name as a static chip in the seamless-output position.
    const output = document.createElement("span");
    output.className = "media-output";
    output.innerHTML = `${PAGE_ICON.devices}<span>这台电脑</span>`;

    const info = document.createElement("div");
    info.className = "media-info";
    const title = document.createElement("div");
    title.className = "media-title";
    const artist = document.createElement("div");
    artist.className = "media-artist";
    info.append(title, artist);

    const play = document.createElement("button");
    play.type = "button";
    play.className = "media-play";
    play.setAttribute("aria-label", "播放");
    play.title = "播放";
    play.innerHTML = PAGE_ICON.play + PAGE_ICON.pause;

    const bottom = document.createElement("div");
    bottom.className = "media-bottom";
    const prev = icon("prev", "上一首");
    const next = icon("next", "下一首");

    const progress = document.createElement("div");
    progress.className = "media-progress";
    progress.setAttribute("role", "slider");
    progress.setAttribute("aria-label", "播放进度");
    progress.setAttribute("data-no-unlock-swipe", "1");
    progress.tabIndex = -1;
    const lines = document.createElement("div");
    lines.className = "mp-lines";
    lines.innerHTML = [
      '<span class="mp-base"></span>',
      '<span class="mp-fill"></span>',
      '<span class="mp-waves" aria-hidden="true">',
      '<span class="mp-wave-clip"><span class="mp-wave-run"><span class="mp-wave"></span></span></span>',
      '<span class="mp-wave-clip mp-active-clip"><span class="mp-wave-run"><span class="mp-wave"></span></span></span>',
      "</span>",
      '<span class="mp-thumb" aria-hidden="true"></span>',
    ].join("");
    progress.append(lines);

    const elapsed = document.createElement("span");
    elapsed.className = "media-time media-time-elapsed";
    elapsed.setAttribute("aria-hidden", "true");
    const total = document.createElement("span");
    total.className = "media-time media-time-total";
    total.setAttribute("aria-hidden", "true");
    bottom.append(prev, progress, next, elapsed, total);

    card.append(art, scrim, app, output, info, play, bottom);

    const ref = {
      el: card,
      artA,
      artB,
      artShown: null,
      artUrl: null,
      artToken: 0,
      appTile,
      title,
      artist,
      play,
      prev,
      next,
      progress,
      activeClip: lines.querySelector(".mp-active-clip"),
      fill: lines.querySelector(".mp-fill"),
      thumb: lines.querySelector(".mp-thumb"),
      elapsed,
      total,
      session: null,
      playing: false,
      seekable: false,
      hasProgress: false,
      progressWidth: 0,
      scrubbing: false,
      scrubPos: 0,
      scrubPointerId: null,
      scrubRect: null,
      optimisticPlaying: null,
      optimisticUntil: 0,
      optimisticTimer: 0,
      localSeek: null,
    };
    bindCard(ref);
    return ref;
  }

  function formatClock(ms) {
    let total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function paletteFor(seed) {
    if (!seed || !monet || typeof monet.schemeFromSeed !== "function") return null;
    if (state.paletteCache.has(seed)) return state.paletteCache.get(seed);
    try {
      const scheme = monet.schemeFromSeed(seed, true);
      if (!scheme || !scheme.colors) return null;
      const palette = {
        accent: scheme.colors.primary,
        onAccent: scheme.colors.onPrimary,
        tint: scheme.colors.primaryContainer,
        tint2: scheme.colors.secondaryContainer,
      };
      if (state.paletteCache.size > 32) state.paletteCache.delete(state.paletteCache.keys().next().value);
      state.paletteCache.set(seed, palette);
      return palette;
    } catch (e) {
      return null;
    }
  }

  function applyCardPalette(ref, session) {
    const palette = paletteFor(session.artSeed);
    if (palette) {
      ref.el.style.setProperty("--media-accent", palette.accent);
      ref.el.style.setProperty("--media-on-accent", palette.onAccent);
      ref.el.style.setProperty("--media-tint", palette.tint);
      ref.el.style.setProperty("--media-tint-2", palette.tint2);
    } else {
      ref.el.style.removeProperty("--media-accent");
      ref.el.style.removeProperty("--media-on-accent");
      ref.el.style.removeProperty("--media-tint");
      ref.el.style.removeProperty("--media-tint-2");
    }
  }

  function setArt(ref, url) {
    const next = url || null;
    if (ref.artUrl === next) return;
    const token = ++ref.artToken;
    ref.artUrl = next;
    const shown = ref.artShown === ref.artA ? ref.artA : ref.artB;
    if (!next) {
      ref.artA.classList.remove("show");
      ref.artB.classList.remove("show");
      ref.artA.removeAttribute("src");
      ref.artB.removeAttribute("src");
      ref.artShown = null;
      return;
    }
    const incoming = ref.artShown === ref.artA ? ref.artB : ref.artA;
    const outgoing = ref.artShown;
    const finish = () => {
      if (ref.artToken !== token) return;
      incoming.classList.add("show");
      if (outgoing) outgoing.classList.remove("show");
      ref.artShown = incoming;
    };
    incoming.onload = finish;
    incoming.onerror = () => {
      if (ref.artToken !== token) return;
      incoming.classList.remove("show");
      if (!outgoing) ref.artShown = null;
    };
    incoming.src = next;
    if (incoming.complete && incoming.naturalWidth > 0) finish();
  }

  function visualPlaying(ref) {
    if (ref.optimisticPlaying !== null) return ref.optimisticPlaying;
    return Boolean(ref.session && ref.session.playing);
  }

  function clearOptimistic(ref) {
    clearTimeout(ref.optimisticTimer);
    ref.optimisticTimer = 0;
    ref.optimisticPlaying = null;
    ref.optimisticUntil = 0;
  }

  function clearLocalSeek(ref) {
    ref.localSeek = null;
  }

  function applyCard(ref, session) {
    ref.session = session;
    if (ref.optimisticPlaying !== null &&
        (session.playing === ref.optimisticPlaying || Date.now() > ref.optimisticUntil)) {
      clearOptimistic(ref);
    }
    if (ref.localSeek && (Date.now() > ref.localSeek.until ||
        Math.abs(session.timeline.positionMs - ref.localSeek.positionMs) < 1500)) {
      clearLocalSeek(ref);
    }
    const title = session.title || session.appName || "";
    const artist = session.artist || "";
    ref.title.textContent = title || "正在播放";
    ref.artist.textContent = artist;
    ref.artist.classList.toggle("hidden", !artist);
    ref.el.style.setProperty("--media-artist-gap", artist ? "2px" : "0px");
    ref.appTile.innerHTML = PAGE_ICON.note;

    const a11yTitle = title || "正在播放";
    ref.el.setAttribute("aria-label", artist ? `正在播放：${a11yTitle}，${artist}` : `正在播放：${a11yTitle}`);
    ref.appTile.setAttribute("aria-hidden", "true");

    ref.playing = visualPlaying(ref);
    ref.el.classList.toggle("is-playing", ref.playing);
    const controls = session.controls || {};
    const canPlay = Boolean(controls.toggle || (ref.playing ? controls.pause : controls.play));
    ref.play.disabled = !canPlay;
    ref.play.setAttribute("aria-label", ref.playing ? "暂停" : "播放");
    ref.play.title = ref.playing ? "暂停" : "播放";
    ref.play.dataset.action = controls.toggle ? "toggle" : (ref.playing ? "pause" : "play");
    ref.prev.disabled = !controls.previous;
    ref.next.disabled = !controls.next;

    const tl = session.timeline || {};
    ref.hasProgress = Boolean(tl.hasProgress) && tl.endMs > tl.startMs;
    ref.seekable = Boolean(tl.seekable) && ref.hasProgress;
    ref.el.classList.toggle("no-progress", !ref.hasProgress);
    ref.el.classList.toggle("seekable", ref.seekable);
    ref.progress.tabIndex = ref.seekable ? 0 : -1;
    ref.progress.setAttribute("aria-disabled", ref.seekable ? "false" : "true");
    ref.progress.classList.toggle("not-seekable", !ref.seekable);

    applyCardPalette(ref, session);
    setArt(ref, session.artUrl);
    applyProgress(ref);
  }

  function currentPosition(ref) {
    const tl = ref.session && ref.session.timeline;
    if (!tl || !tl.hasProgress) return 0;
    if (ref.scrubbing) return ref.scrubPos;
    if (ref.localSeek) return ref.localSeek.positionMs;
    let pos = Number(tl.positionMs) || 0;
    if (visualPlaying(ref) && tl.capturedAtMs) {
      pos += Math.max(0, Date.now() - tl.capturedAtMs);
    }
    if (pos < tl.startMs) pos = tl.startMs;
    if (pos > tl.endMs) pos = tl.endMs;
    return pos;
  }

  function applyProgress(ref) {
    if (!ref.session) return;
    const tl = ref.session.timeline || {};
    if (!ref.hasProgress || !(tl.endMs > tl.startMs)) {
      ref.progress.setAttribute("aria-valuemin", "0");
      ref.progress.setAttribute("aria-valuemax", "0");
      ref.progress.setAttribute("aria-valuenow", "0");
      return;
    }
    const pos = Math.min(tl.endMs, Math.max(tl.startMs, currentPosition(ref)));
    const fraction = Math.min(1, Math.max(0, (pos - tl.startMs) / (tl.endMs - tl.startMs)));
    const width = ref.progressWidth || ref.progress.clientWidth || 0;
    const p = fraction.toFixed(4);
    ref.progress.style.setProperty("--p", p);
    ref.activeClip.style.clipPath = `inset(0 ${((1 - fraction) * 100).toFixed(3)}% 0 0)`;
    ref.thumb.style.transform = `translate3d(${(fraction * width - 2).toFixed(2)}px, -50%, 0)`;
    ref.elapsed.textContent = formatClock(pos - tl.startMs);
    ref.total.textContent = formatClock(tl.endMs - tl.startMs);
    const minSec = Math.round(tl.startMs / 1000);
    const maxSec = Math.round(tl.endMs / 1000);
    const nowSec = Math.round(pos / 1000);
    ref.progress.setAttribute("aria-valuemin", String(minSec));
    ref.progress.setAttribute("aria-valuemax", String(maxSec));
    ref.progress.setAttribute("aria-valuenow", String(nowSec));
    ref.progress.setAttribute("aria-valuetext", `${formatClock(pos - tl.startMs)} / ${formatClock(tl.endMs - tl.startMs)}`);
  }

  function setScrubbing(ref, on) {
    if (ref.scrubbing === on) return;
    ref.scrubbing = on;
    ref.el.classList.toggle("scrubbing", on);
    if (!on) {
      ref.scrubPointerId = null;
      ref.scrubRect = null;
      clearTimeout(ref._progressWidthTimer);
      ref._progressWidthTimer = setTimeout(() => {
        if (!ref.scrubbing) applyProgress(ref);
      }, 450);
    }
  }

  function scrubTo(ref, clientX) {
    if (!ref.scrubRect || !ref.session || !ref.session.timeline) return;
    const tl = ref.session.timeline;
    const width = Math.max(1, ref.scrubRect.width);
    const f = Math.min(1, Math.max(0, (clientX - ref.scrubRect.left) / width));
    const pos = tl.startMs + f * (tl.endMs - tl.startMs);
    ref.scrubPos = pos;
    applyProgress(ref);
  }

  function finishScrub(ref, cancelled) {
    if (!ref.scrubPointerId && !ref.scrubbing) return;
    const pointerId = ref.scrubPointerId;
    const seek = !cancelled && ref.seekable;
    const target = ref.scrubPos;
    try {
      if (pointerId != null) ref.progress.releasePointerCapture(pointerId);
    } catch (e) {}
    setScrubbing(ref, false);
    if (!seek) {
      applyProgress(ref);
      return;
    }
    ref.localSeek = { positionMs: target, until: Date.now() + 1400 };
    applyProgress(ref);
    const id = ref.session.id;
    clearTimeout(ref._seekTimer);
    ref._seekTimer = setTimeout(() => {
      if (ref.localSeek) {
        ref.localSeek = null;
        applyProgress(ref);
      }
    }, 1600);
    Promise.resolve(api.media.command({ id, action: "seek", positionMs: target }))
      .then((reply) => {
        if (reply && reply.ok) return;
        if (ref.localSeek) {
          ref.localSeek = null;
          applyProgress(ref);
        }
      })
      .catch(() => {
        if (ref.localSeek) {
          ref.localSeek = null;
          applyProgress(ref);
        }
      });
  }

  function bindProgress(ref) {
    const progress = ref.progress;

    progress.addEventListener("pointerdown", (event) => {
      if (event.button > 0 || !ref.seekable || !ref.session) return;
      const tl = ref.session.timeline;
      if (!tl || !tl.hasProgress) return;
      event.preventDefault();
      ref.scrubRect = progress.getBoundingClientRect();
      ref.scrubPointerId = event.pointerId;
      // Start the drag exactly at the pointer, not at the current position.
      setScrubbing(ref, true);
      scrubTo(ref, event.clientX);
      // Touch already has implicit capture on the pressed child.
      if (event.pointerType !== "touch") {
        try { progress.setPointerCapture(event.pointerId); } catch (e) {}
      }
    });
    progress.addEventListener("pointermove", (event) => {
      if (!ref.scrubbing || event.pointerId !== ref.scrubPointerId) return;
      event.preventDefault();
      scrubTo(ref, event.clientX);
    });
    const end = (event) => {
      if (!ref.scrubbing || event.pointerId !== ref.scrubPointerId) return;
      if (event.type === "pointerup") event.preventDefault();
      finishScrub(ref, event.type === "pointercancel");
    };
    progress.addEventListener("pointerup", end);
    progress.addEventListener("pointercancel", end);
    progress.addEventListener("lostpointercapture", (event) => {
      if (event.target !== progress) return;
      if (ref.scrubbing && event.pointerId === ref.scrubPointerId) finishScrub(ref, true);
    });
    progress.addEventListener("keydown", (event) => {
      if (!ref.seekable || !ref.session) return;
      const tl = ref.session.timeline;
      let target = null;
      if (event.key === "ArrowLeft") target = currentPosition(ref) - 5000;
      else if (event.key === "ArrowRight") target = currentPosition(ref) + 5000;
      else if (event.key === "Home") target = tl.startMs;
      else if (event.key === "End") target = tl.endMs;
      if (target == null) return;
      event.preventDefault();
      target = Math.min(tl.endMs, Math.max(tl.startMs, target));
      clearTimeout(ref._seekTimer);
      ref.localSeek = { positionMs: target, until: Date.now() + 1400 };
      applyProgress(ref);
      Promise.resolve(api.media.command({ id: ref.session.id, action: "seek", positionMs: target }))
        .then((reply) => { if (!reply || !reply.ok) { ref.localSeek = null; applyProgress(ref); } })
        .catch(() => { ref.localSeek = null; applyProgress(ref); });
    });
  }

  function applyOptimisticPlay(ref, desired) {
    // Re-anchor the timeline at the moment of the tap.  A paused session can
    // have a stale capturedAtMs (no poll updates while paused); without this
    // the play tap would make the progress bar jump by the idle time.
    if (ref.session && ref.session.timeline && ref.session.timeline.hasProgress) {
      ref.session.timeline.positionMs = currentPosition(ref);
      ref.session.timeline.capturedAtMs = Date.now();
    }
    ref.optimisticPlaying = desired;
    ref.optimisticUntil = Date.now() + 1600;
    clearTimeout(ref.optimisticTimer);
    ref.optimisticTimer = setTimeout(() => {
      if (ref.optimisticPlaying === null) return;
      ref.optimisticPlaying = null;
      ref.optimisticUntil = 0;
      if (ref.session) {
        ref.playing = visualPlaying(ref);
        ref.el.classList.toggle("is-playing", ref.playing);
        const controls = ref.session.controls || {};
        ref.play.setAttribute("aria-label", ref.playing ? "暂停" : "播放");
        ref.play.title = ref.playing ? "暂停" : "播放";
        ref.play.dataset.action = controls.toggle ? "toggle" : (ref.playing ? "pause" : "play");
        applyProgress(ref);
      }
    }, 1700);
    ref.playing = desired;
    ref.el.classList.toggle("is-playing", desired);
    const controls = ref.session.controls || {};
    ref.play.setAttribute("aria-label", desired ? "暂停" : "播放");
    ref.play.title = desired ? "暂停" : "播放";
    ref.play.dataset.action = controls.toggle ? "toggle" : (desired ? "pause" : "play");
    applyProgress(ref);
  }

  function command(ref, action, extra) {
    if (!ref || !ref.session) return Promise.resolve({ ok: false });
    const payload = Object.assign({ id: ref.session.id, action }, extra || {});
    return Promise.resolve(api.media.command(payload)).catch(() => ({ ok: false }));
  }

  function bindCard(ref) {
    ref.play.addEventListener("click", () => {
      if (ref.play.disabled || !ref.session) return;
      const desired = !visualPlaying(ref);
      const action = ref.session.controls.toggle ? "toggle" : (desired ? "play" : "pause");
      applyOptimisticPlay(ref, desired);
      command(ref, action).then((reply) => {
        if (!reply || !reply.ok) {
          clearOptimistic(ref);
          if (ref.session) applyCard(ref, ref.session);
        }
      });
    });
    ref.prev.addEventListener("click", () => {
      if (ref.prev.disabled) return;
      command(ref, "previous");
    });
    ref.next.addEventListener("click", () => {
      if (ref.next.disabled) return;
      command(ref, "next");
    });
    bindProgress(ref);
  }

  function cardFor(session) {
    let ref = state.cards.get(session.id);
    if (!ref) {
      ref = createCard();
      ref.el.dataset.mediaId = session.id;
      state.cards.set(session.id, ref);
      track.append(ref.el);
    }
    return ref;
  }

  function scrollToIndex(index, behavior) {
    const width = track.clientWidth || state.pageWidth;
    if (!width) return;
    state.pageWidth = width;
    const max = Math.max(0, state.sessions.length - 1);
    const target = Math.min(max, Math.max(0, index));
    track.scrollTo({ left: target * width, behavior: behavior || "auto" });
  }

  function markActive(index, syncScroll, behavior) {
    if (!state.sessions.length) return;
    const i = Math.min(state.sessions.length - 1, Math.max(0, index));
    const id = state.sessions[i].id;
    if (state.activeId !== id) state.activeId = id;
    updatePageButtons(i);
    if (syncScroll) scrollToIndex(i, behavior);
  }

  function updatePageButtons(activeIndex) {
    state.pageButtons.forEach((button, index) => {
      const active = index === activeIndex;
      button.classList.toggle("active", active);
      button.setAttribute("aria-current", active ? "true" : "false");
      const session = state.sessions[index];
      const label = session && (session.title || session.appName) ? `切换到：${session.title || session.appName}` : `媒体 ${index + 1}`;
      button.setAttribute("aria-label", label);
    });
  }

  function rebuildPages() {
    pages.innerHTML = "";
    state.pageButtons = [];
    state.sessions.forEach((session, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "media-page";
      button.dataset.index = String(index);
      const dot = document.createElement("span");
      dot.className = "media-page-dot";
      dot.setAttribute("aria-hidden", "true");
      button.append(dot);
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        state.userSelected = true;
        state.touchActive = false;
        markActive(index, true, reduceMotion ? "auto" : "smooth");
      });
      pages.append(button);
      state.pageButtons.push(button);
    });
    pages.classList.toggle("hidden", state.sessions.length <= 1);
  }

  function indexFromScroll() {
    const width = track.clientWidth || state.pageWidth || 1;
    const raw = Math.round(track.scrollLeft / width);
    return Math.min(state.sessions.length - 1, Math.max(0, raw));
  }

  function scheduleScrollUpdate() {
    if (state.scrollRaf) return;
    state.scrollRaf = requestAnimationFrame(() => {
      state.scrollRaf = 0;
      if (!state.sessions.length) return;
      const index = indexFromScroll();
      const id = state.sessions[index] && state.sessions[index].id;
      if (id) state.activeId = id;
      updatePageButtons(index);
    });
  }

  function capturePageWidth() {
    const width = track.clientWidth;
    if (!width) return false;
    const changed = width !== state.pageWidth;
    state.pageWidth = width;
    for (const ref of state.cards.values()) {
      ref.progressWidth = ref.progress.clientWidth || ref.progress.getBoundingClientRect().width || 0;
      if (ref.session) applyProgress(ref);
    }
    return changed;
  }

  function dropMissingSessions(sessions) {
    const live = new Set(sessions.map((s) => s.id));
    for (const [id, ref] of state.cards) {
      if (live.has(id)) continue;
      clearTimeout(ref.optimisticTimer);
      clearTimeout(ref._seekTimer);
      ref.el.remove();
      state.cards.delete(id);
    }
  }

  function applyState(next) {
    const raw = next && Array.isArray(next.sessions) ? next.sessions : [];
    const sessions = raw.filter((s) => s && s.id && (s.title || s.artist || s.playing || s.playbackStatus === "paused")).slice(0, 8);
    const previousIds = state.sessions.map((s) => s.id);
    const previousCurrent = state.currentId;
    state.sessions = sessions;
    state.currentId = next && next.currentId ? next.currentId : null;

    if (!sessions.length) {
      for (const [id, ref] of state.cards) {
        clearTimeout(ref.optimisticTimer);
        clearTimeout(ref._seekTimer);
        ref.el.remove();
        state.cards.delete(id);
      }
      state.activeId = null;
      state.userSelected = false;
      state.initialised = false;
      state.pageButtons = [];
      pages.innerHTML = "";
      pages.classList.add("hidden");
      root.classList.remove("has-media");
      widget.classList.add("hidden");
      return;
    }

    const initial = !state.initialised;
    state.initialised = true;
    root.classList.add("has-media");
    widget.classList.remove("hidden");

    let targetId = state.activeId;
    const activeIndex = sessions.findIndex((s) => s.id === targetId);
    if (activeIndex < 0) targetId = null;
    if (!state.userSelected) {
      const currentIndex = sessions.findIndex((s) => s.id === state.currentId);
      if (currentIndex >= 0 && (!initial || !targetId || state.currentId !== previousCurrent)) {
        targetId = state.currentId;
      }
    }
    if (!targetId) {
      const currentIndex = sessions.findIndex((s) => s.id === state.currentId);
      targetId = currentIndex >= 0 ? state.currentId : sessions[0].id;
    }

    for (const session of sessions) cardFor(session);
    dropMissingSessions(sessions);

    // Keep DOM order in sync with the snapshot without recreating cards.
    sessions.forEach((session, index) => {
      const ref = state.cards.get(session.id);
      if (track.children[index] !== ref.el) track.insertBefore(ref.el, track.children[index] || null);
      applyCard(ref, session);
    });

    const newIds = sessions.map((s) => s.id);
    const orderChanged = newIds.length !== previousIds.length || newIds.some((id, i) => id !== previousIds[i]);
    const countChanged = state.pageButtons.length !== sessions.length;
    if (countChanged) rebuildPages();
    const targetIndex = Math.max(0, sessions.findIndex((s) => s.id === targetId));
    state.activeId = sessions[targetIndex].id;
    updatePageButtons(targetIndex);

    const widthChanged = capturePageWidth();
    if (initial || orderChanged || countChanged || widthChanged) {
      // A snapshot may land while a finger/drag owns horizontal scrolling.
      // In that case sizing changes are applied once the gesture is over.
      if (!state.drag && !state.touchActive) {
        scrollToIndex(targetIndex, "auto");
        updatePageButtons(targetIndex);
      }
    } else if (!state.userSelected) {
      const nowIndex = indexFromScroll();
      const currentIndex = sessions.findIndex((s) => s.id === state.currentId);
      if (currentIndex >= 0 && nowIndex !== currentIndex && state.currentId !== previousCurrent) {
        scrollToIndex(currentIndex, reduceMotion ? "auto" : "smooth");
        state.activeId = sessions[currentIndex].id;
        updatePageButtons(currentIndex);
      }
    }
    if (initial || orderChanged) scheduleScrollUpdate();
  }

  function bindCarousel() {
    // Native scrolling is used for touch; mouse/pen drags are translated to
    // scrollLeft while snapping is suspended.  CSS handles only transforms.
    track.addEventListener("pointerdown", (event) => {
      if (event.button > 0) return;
      state.userSelected = true;
      if (event.pointerType === "touch") {
        state.touchActive = true;
        return;
      }
      const target = event.target;
      if (target && target.closest && target.closest("button, .media-progress")) return;
      state.drag = {
        pointerId: event.pointerId,
        x: event.clientX,
        startLeft: track.scrollLeft,
        moved: false,
        lastX: event.clientX,
        lastT: performance.now(),
        vx: 0,
        width: track.clientWidth || 1,
      };
    });
    track.addEventListener("pointermove", (event) => {
      const d = state.drag;
      if (!d || d.pointerId !== event.pointerId) return;
      const dx = event.clientX - d.x;
      if (!d.moved) {
        if (Math.abs(dx) < 8) return;
        d.moved = true;
        d.startLeft = track.scrollLeft;
        track.classList.add("dragging");
        try { track.setPointerCapture(event.pointerId); } catch (e) {}
      }
      event.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - d.lastT);
      d.vx = (event.clientX - d.lastX) / dt;
      d.lastX = event.clientX;
      d.lastT = now;
      track.scrollLeft = d.startLeft - dx;
      scheduleScrollUpdate();
    });
    const endDrag = (event, cancelled) => {
      const d = state.drag;
      if (!d || d.pointerId !== event.pointerId) return;
      state.drag = null;
      if (!d.moved) return;
      track.classList.remove("dragging");
      try { if (track.hasPointerCapture(event.pointerId)) track.releasePointerCapture(event.pointerId); } catch (e) {}
      if (cancelled) {
        scrollToIndex(indexFromScroll(), reduceMotion ? "auto" : "smooth");
        return;
      }
      const pageWidth = track.clientWidth || d.width || 1;
      const velocity = d.vx;
      const current = indexFromScroll();
      let target = Math.round(track.scrollLeft / pageWidth);
      if (velocity < -0.45) target = Math.ceil(track.scrollLeft / pageWidth + 0.08);
      else if (velocity > 0.45) target = Math.floor(track.scrollLeft / pageWidth - 0.08);
      target = Math.min(state.sessions.length - 1, Math.max(0, target));
      if (target === current) target = current;
      scrollToIndex(target, reduceMotion ? "auto" : "smooth");
    };
    track.addEventListener("pointerup", (event) => endDrag(event, false));
    track.addEventListener("pointercancel", (event) => endDrag(event, true));
    track.addEventListener("lostpointercapture", (event) => {
      if (event.target !== track) return;
      if (state.drag && state.drag.pointerId === event.pointerId) endDrag(event, true);
    });
    track.addEventListener("scroll", () => {
      scheduleScrollUpdate();
    }, { passive: true });
    track.addEventListener("scrollend", () => {
      scheduleScrollUpdate();
    }, { passive: true });
    track.addEventListener("touchstart", () => {
      state.userSelected = true;
      state.touchActive = true;
    }, { passive: true });
    track.addEventListener("touchend", () => {
      state.touchActive = false;
      scheduleScrollUpdate();
    }, { passive: true });
    track.addEventListener("touchcancel", () => {
      state.touchActive = false;
    }, { passive: true });
    track.addEventListener("wheel", (event) => {
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) state.userSelected = true;
    }, { passive: true });
  }

  function init() {
    bindCarousel();
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(() => {
        const changed = capturePageWidth();
        if (changed && !state.drag && !state.touchActive) {
          const index = Math.max(0, state.sessions.findIndex((s) => s.id === state.activeId));
          scrollToIndex(index, "auto");
        }
      });
      observer.observe(track);
    }
    Promise.resolve(api.media.list()).then(applyState).catch(() => {});
    if (typeof api.media.onUpdated === "function") {
      api.media.onUpdated(applyState);
    }
  }

  init();
})();
