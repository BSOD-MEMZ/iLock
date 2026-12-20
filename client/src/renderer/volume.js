"use strict";
/**
 * Lock-screen volume / output card, shared by the status-bar volume icon and
 * the now-playing card's "这台电脑" output chip.
 *
 * Layout and motion follow LineageOS 22.2 SystemUI:
 *   packages/SystemUI/res/layout/media_output_dialog.xml
 *   packages/SystemUI/res/layout/media_output_list_item_advanced.xml
 *   packages/SystemUI/src/com/android/systemui/media/dialog/MediaOutputBaseDialog.java
 *   packages/SystemUI/src/com/android/systemui/media/dialog/MediaOutputAdapter.java
 *   packages/SystemUI/animation/src/com/android/systemui/animation/DialogTransitionAnimator.kt
 *
 * DialogTransitionAnimator uses 500 ms (Interpolators.EMPHASIZED =
 * cubic-bezier(.2, 0, 0, 1)) for the bounds/corner morph.  The clicked view is
 * hidden and a ghost of that view travels into the dialog; the original
 * remains INVISIBLE for as long as the dialog is open (ViewDialogTransition
 * AnimatorController).
 *
 * iLock keeps the whole dialog card (surface and content) as one transform
 * instead of fading the content in separately: the card itself expands from
 * the clicked view's bounds to its centred resting bounds, while the source
 * ghost rides the same bounds. The two surfaces cross-dissolve linearly over
 * the whole 500 ms transition (the source label leaves after 90 ms on open and
 * rejoins with the AOSP 200 ms + 183 ms (0, 0, .6, 1) window on close), so
 * the card never snaps to the media-card pill colour only at the end.  When a media
 * session has artwork, the dialog colours are derived from that artwork's
 * SMTC seed (the same colour source SystemUI uses), not from the wallpaper.
 * The media output list then cross-fades the selected device row's active
 * seekbar background over 500 ms with a linear interpolator.
 *
 * Variables:
 *   window.ILockVolumePanel.open({ source, session })
 *   window.ILockVolumePanel.close()
 *   window.ILockVolumePanel.toggle({ source, session })
 *   window.ILockVolumePanel.isOpen()
 */
(() => {
  const api = window.ILock;
  const root = document.getElementById("lock-root");
  const layer = document.getElementById("volume-layer");
  const card = document.getElementById("volume-card");
  const scrim = document.getElementById("volume-scrim");
  const titleEl = document.getElementById("volume-title");
  const subtitleEl = document.getElementById("volume-subtitle");
  const artEl = document.getElementById("volume-art");
  const artFallback = document.getElementById("volume-art-fallback");
  const appGlyph = document.getElementById("volume-app-glyph");
  const device = document.getElementById("volume-device");
  const slider = document.getElementById("volume-slider");
  const fillTrack = document.getElementById("volume-track");
  const glyphEl = document.getElementById("volume-device-glyph");
  const valueEl = document.getElementById("volume-value");
  const done = document.getElementById("volume-done");
  const btnVolume = document.getElementById("btn-volume");
  if (!api || !api.audio || !root || !layer || !card || !scrim ||
      !device || !slider || !fillTrack || !glyphEl || !valueEl || !done || !btnVolume) return;

  // LineageOS 22.2 DialogTransitionAnimator + ActivityTransitionAnimator:
  //   TIMINGS.totalDuration = 500
  //   contentBeforeFadeOut = 200 ms (LINEAR_OUT_SLOW_IN)
  //   contentAfterFadeIn  = delay 200 ms + 183 ms (0, 0, .6, 1)
  //   INTERPOLATORS.positionInterpolator = Interpolators.EMPHASIZED
  // Surfaces cross-dissolve linearly over the full 500 ms; the label uses a
  // short 90 ms hand-off on open and the 200 ms + 183 ms AOSP window on close.
  const MOTION = {
    duration: 500,
    emphasized: "cubic-bezier(0.2, 0, 0, 1)",
    contentOut: "cubic-bezier(0, 0, 0.2, 1)",
    contentIn: "cubic-bezier(0, 0, 0.6, 1)",
    contentOutDuration: 200,
    contentInDelay: 200,
    contentInDuration: 183,
    sourceLabelOutDuration: 90,
  };
  const PALETTE_VARS = [
    "--vol-dialog-bg", "--vol-item-bg", "--vol-active-bg", "--vol-progress",
    "--vol-content", "--vol-title", "--vol-button-bg", "--vol-button-text", "--vol-meta",
  ];
  // Exact LineageOS 22.2 SystemUI volume glyphs:
  //   res/drawable/media_output_icon_volume.xml      (24 dp)
  //   res/drawable/media_output_icon_volume_off.xml  (48 dp viewport)
  const VOLUME_GLYPH = {
    on: {
      viewBox: "0 0 24 24",
      data: "M14,20.725V18.675Q16.25,18.025 17.625,16.175Q19,14.325 19,11.975Q19,9.625 17.625,7.775Q16.25,5.925 14,5.275V3.225Q17.1,3.925 19.05,6.362Q21,8.8 21,11.975Q21,15.15 19.05,17.587Q17.1,20.025 14,20.725ZM3,15V9H7L12,4V20L7,15ZM14,16V7.95Q15.125,8.475 15.812,9.575Q16.5,10.675 16.5,12Q16.5,13.325 15.812,14.4Q15.125,15.475 14,16ZM10,8.85 L7.85,11H5V13H7.85L10,15.15ZM7.5,12Z",
    },
    off: {
      viewBox: "0 0 48 48",
      data: "M40.65,45.2 L34.05,38.6Q32.65,39.6 31.025,40.325Q29.4,41.05 27.65,41.45V38.35Q28.8,38 29.875,37.575Q30.95,37.15 31.9,36.45L23.65,28.15V40L13.65,30H5.65V18H13.45L2.45,7L4.6,4.85L42.8,43ZM38.85,33.6 L36.7,31.45Q37.7,29.75 38.175,27.85Q38.65,25.95 38.65,23.95Q38.65,18.8 35.65,14.725Q32.65,10.65 27.65,9.55V6.45Q33.85,7.85 37.75,12.725Q41.65,17.6 41.65,23.95Q41.65,26.5 40.95,28.95Q40.25,31.4 38.85,33.6ZM32.15,26.9 L27.65,22.4V15.9Q30,17 31.325,19.2Q32.65,21.4 32.65,24Q32.65,24.75 32.525,25.475Q32.4,26.2 32.15,26.9ZM23.65,18.4 L18.45,13.2 23.65,8ZM20.65,32.7V25.2L16.45,21H8.65V27H14.95ZM18.55,23.1Z",
    },
  };
  const reduceMotion = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  function svg(icon, size) {
    const glyph = VOLUME_GLYPH[icon] || VOLUME_GLYPH.on;
    return `<svg viewBox="${glyph.viewBox}" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="${glyph.data}"/></svg>`;
  }
  const clampVolume = (v) => Math.min(100, Math.max(0, Math.round(Number(v) || 0)));

  let audio = { available: false, volume: 0, muted: false };
  let mediaState = { sessions: [], currentId: null };
  let contextSession = null;
  let sourceEl = null;
  let ghostEl = null;
  let open = false;
  let openReady = false;
  let closeQueued = false;
  let openToken = 0;
  let animations = [];
  let drag = null;
  let valueFlashTimer = 0;

  // ---------------------------------------------------------------- volume data
  function isMuted() {
    return Boolean(audio.muted || audio.volume === 0);
  }

  function renderIcon() {
    const muted = isMuted();
    btnVolume.innerHTML = svg(muted ? "off" : "on", 22);
    btnVolume.classList.toggle("is-muted", muted);
    btnVolume.classList.toggle("unavailable", !audio.available);
    const label = !audio.available ? "音量不可用" : (muted ? "已静音" : `音量 ${audio.volume}%`);
    btnVolume.title = label;
    btnVolume.setAttribute("aria-label", label);
    glyphEl.innerHTML = svg(muted ? "off" : "on", 24);
  }

  function applyVolumeVisual() {
    renderIcon();
    if (!drag) {
      device.style.setProperty("--vol-fill", `${audio.volume}%`);
      slider.setAttribute("aria-valuenow", String(audio.volume));
      slider.setAttribute("aria-valuetext", `${audio.volume}%`);
      slider.tabIndex = audio.available ? 0 : -1;
      slider.setAttribute("aria-disabled", audio.available ? "false" : "true");
      device.classList.toggle("unavailable", !audio.available);
      valueEl.textContent = `${audio.volume}%`;
    }
  }

  function applyAudio(next) {
    if (!next || typeof next !== "object") return;
    audio = {
      available: Boolean(next.available),
      volume: clampVolume(next.volume),
      muted: Boolean(next.muted),
    };
    applyVolumeVisual();
  }

  function setDragValue(value) {
    const v = clampVolume(value);
    audio.volume = v;
    if (v > 0) audio.muted = false;
    device.style.setProperty("--vol-fill", `${v}%`);
    device.classList.add("dragging");
    glyphEl.innerHTML = svg(isMuted() ? "off" : "on", 24);
    valueEl.textContent = `${v}%`;
    slider.setAttribute("aria-valuenow", String(v));
    slider.setAttribute("aria-valuetext", `${v}%`);
    btnVolume.classList.toggle("is-muted", isMuted());
  }

  // The media output SeekBar uses a 1/1000 progress scale; for the system
  // endpoint 0..100 is equivalent.  Requests are coalesced to one per ~35 ms
  // while a finger is moving, and the final value is flushed on release.
  let sendTimer = 0;
  let pendingVolume = null;
  let lastSentVolume = -1;
  let lastSendAt = 0;

  function flushVolume() {
    sendTimer = 0;
    if (pendingVolume === null) return;
    const value = pendingVolume;
    pendingVolume = null;
    if (value === lastSentVolume) return;
    lastSentVolume = value;
    lastSendAt = performance.now();
    Promise.resolve(api.audio.setVolume(value)).then((reply) => {
      if (!reply || !reply.ok) {
        lastSentVolume = -1;
        return api.audio.get().then(applyAudio, () => {});
      }
      return null;
    }).catch(() => {
      lastSentVolume = -1;
      Promise.resolve(api.audio.get()).then(applyAudio).catch(() => {});
    });
  }

  function queueVolume(value) {
    pendingVolume = value;
    if (sendTimer) return;
    const wait = Math.max(0, 35 - (performance.now() - lastSendAt));
    if (wait <= 0) flushVolume();
    else sendTimer = setTimeout(flushVolume, wait);
  }

  function commitVolume(value) {
    pendingVolume = value;
    clearTimeout(sendTimer);
    sendTimer = 0;
    flushVolume();
  }

  function flashValue() {
    clearTimeout(valueFlashTimer);
    device.classList.add("show-value");
    valueFlashTimer = setTimeout(() => device.classList.remove("show-value"), 900);
  }

  // ---------------------------------------------------------------- card media
  function headerSession() {
    if (contextSession) {
      const live = mediaState.sessions.find((s) => s.id === contextSession.id);
      return live || contextSession;
    }
    return mediaState.sessions.find((s) => s.id === mediaState.currentId) || mediaState.sessions[0] || null;
  }

  // MediaSwitchingController.setCurrentColorScheme builds the dialog colours
  // from the artwork bitmap of the active media session.  iLock has the
  // artwork's Monet seed (artSeed), so derive the same dark/light local scheme
  // from it and let it override the wallpaper palette while this card is open.
  // Without a session (or artwork) the CSS wallpaper Monet fallback applies.
  function clearCardPalette() {
    for (const name of PALETTE_VARS) layer.style.removeProperty(name);
  }

  function applyCardPalette(session) {
    const monet = window.ILockMonet;
    const seed = session && session.artSeed;
    if (!seed || !monet || typeof monet.schemeFromSeed !== "function") {
      clearCardPalette();
      return;
    }
    try {
      const isDark = !document.body.classList.contains("light");
      const scheme = monet.schemeFromSeed(seed, isDark);
      if (!scheme || !scheme.colors) {
        clearCardPalette();
        return;
      }
      const c = scheme.colors;
      const mix = (a, pct, b) => `color-mix(in srgb, ${a} ${pct}%, ${b})`;
      const vars = isDark ? {
        "--vol-dialog-bg": c.surface,
        "--vol-item-bg": c.surfaceContainerHigh,
        "--vol-active-bg": c.secondaryContainer,
        "--vol-progress": mix(c.secondary, 45, c.secondaryContainer),
        "--vol-content": c.primaryFixed,
        "--vol-title": c.onSurface,
        "--vol-button-bg": c.primary,
        "--vol-button-text": c.onPrimary,
        "--vol-meta": c.onSurfaceVariant,
      } : {
        "--vol-dialog-bg": c.surface,
        "--vol-item-bg": c.surfaceContainerLow,
        "--vol-active-bg": c.primaryContainer,
        "--vol-progress": mix(c.primary, 30, c.primaryContainer),
        "--vol-content": c.primary,
        "--vol-title": c.onSurface,
        "--vol-button-bg": c.primary,
        "--vol-button-text": c.onPrimary,
        "--vol-meta": c.onSurfaceVariant,
      };
      for (const name of PALETTE_VARS) layer.style.setProperty(name, vars[name]);
    } catch (e) {
      clearCardPalette();
    }
  }

  function renderHeader() {
    const session = headerSession();
    applyCardPalette(session);
    titleEl.textContent = (session && session.title) || "媒体";
    const subtitle = (session && (session.artist || "")) || "";
    subtitleEl.textContent = subtitle;
    subtitleEl.classList.toggle("hidden", !subtitle);
    if (appGlyph) appGlyph.classList.toggle("hidden", !session);
    const art = session && session.artUrl ? String(session.artUrl) : "";
    if (art) {
      artEl.src = art;
      artEl.classList.remove("hidden");
      artFallback.classList.add("hidden");
    } else {
      artEl.removeAttribute("src");
      artEl.classList.add("hidden");
      artFallback.classList.remove("hidden");
    }
  }

  artEl.addEventListener("error", () => {
    if (!artEl.getAttribute("src")) return;
    artEl.classList.add("hidden");
    artFallback.classList.remove("hidden");
  });

  function applyMedia(next) {
    mediaState = {
      sessions: next && Array.isArray(next.sessions) ? next.sessions : [],
      currentId: next && next.currentId ? next.currentId : null,
    };
    if (open) renderHeader();
  }

  // ---------------------------------------------------------------- animation
  function cancelAnimations() {
    for (const anim of animations) {
      try { anim.cancel(); } catch (e) {}
    }
    animations = [];
    clearTimeout(valueFlashTimer);
  }

  function layerPoint(rect) {
    const base = layer.getBoundingClientRect();
    return {
      left: rect.left - base.left,
      top: rect.top - base.top,
      width: rect.width,
      height: rect.height,
    };
  }

  function sourceBox() {
    if (!sourceEl || !sourceEl.isConnected) return null;
    const rect = sourceEl.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) return null;
    return layerPoint(rect);
  }

  function targetBox() {
    return layerPoint(card.getBoundingClientRect());
  }

  // The card itself (surface + content) travels between the clicked view's
  // bounds and its centred resting bounds.  Both the card and the source ghost
  // share this transform pair, so the ghost always exactly covers the card
  // while it fades (`ViewDialogTransitionAnimatorController` hides the original
  // source view for the whole time the dialog is open).
  function cardTransformFor(from, to) {
    const fx = from.left + from.width / 2;
    const fy = from.top + from.height / 2;
    const tx = to.left + to.width / 2;
    const ty = to.top + to.height / 2;
    const sx = from.width / Math.max(1, to.width);
    const sy = from.height / Math.max(1, to.height);
    return `translate(${(fx - tx).toFixed(2)}px, ${(fy - ty).toFixed(2)}px) scale(${sx.toFixed(5)}, ${sy.toFixed(5)})`;
  }

  function ghostTransformFor(from, to) {
    const fx = from.left + from.width / 2;
    const fy = from.top + from.height / 2;
    const tx = to.left + to.width / 2;
    const ty = to.top + to.height / 2;
    const sx = to.width / Math.max(1, from.width);
    const sy = to.height / Math.max(1, from.height);
    return `translate(${(tx - fx).toFixed(2)}px, ${(ty - fy).toFixed(2)}px) scale(${sx.toFixed(5)}, ${sy.toFixed(5)})`;
  }

  function hideSource(hidden) {
    if (sourceEl) sourceEl.classList.toggle("volume-source-hidden", Boolean(hidden));
  }

  function removeGhost() {
    if (ghostEl) ghostEl.remove();
    ghostEl = null;
  }

  function createGhost(from) {
    removeGhost();
    if (!sourceEl || !sourceEl.isConnected) return null;
    // The live source is visibility:hidden while the card is open, so clone a
    // temporarily visible copy. No paint can happen inside this synchronous
    // block, therefore the real view never flashes.
    const wasHidden = sourceEl.classList.contains("volume-source-hidden");
    if (wasHidden) sourceEl.classList.remove("volume-source-hidden");
    let clone = null;
    try {
      clone = sourceEl.cloneNode(true);
    } finally {
      if (wasHidden) sourceEl.classList.add("volume-source-hidden");
    }
    if (!clone) return null;
    clone.classList.add("volume-source-clone");
    clone.removeAttribute("id");
    clone.removeAttribute("aria-label");
    clone.removeAttribute("aria-expanded");
    clone.removeAttribute("aria-haspopup");
    clone.removeAttribute("title");
    clone.setAttribute("aria-hidden", "true");
    clone.setAttribute("tabindex", "-1");
    for (const node of clone.querySelectorAll("[id]")) node.removeAttribute("id");
    const ghost = document.createElement("div");
    ghost.className = "volume-source-ghost";
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.left = `${from.left}px`;
    ghost.style.top = `${from.top}px`;
    ghost.style.width = `${from.width}px`;
    ghost.style.height = `${from.height}px`;
    ghost.append(clone);
    layer.append(ghost);
    ghostEl = ghost;
    return ghost;
  }

  function beginOpen() {
    open = true;
    openReady = false;
    closeQueued = false;
    const token = ++openToken;
    cancelAnimations();
    removeGhost();
    layer.classList.remove("hidden", "closing", "opening", "morphing", "animating");
    layer.style.pointerEvents = "";
    layer.setAttribute("aria-hidden", "false");
    root.classList.add("volume-open");
    scrim.style.opacity = "";
    if (sourceEl) sourceEl.setAttribute("aria-expanded", "true");
    renderHeader();
    applyVolumeVisual();
    layer.classList.add("opening");

    const from = sourceBox();
    if (!from || reduceMotion) {
      hideSource(true);
      openReady = true;
      layer.classList.remove("opening");
      focusDialog();
      return;
    }
    // Clone while the source is still visible, then hide the original: the
    // pill itself leaves the media card and is absent from it while the card
    // is open, exactly like GhostView.addGhost().
    const ghost = createGhost(from);
    hideSource(true);
    const to = targetBox();
    layer.classList.add("animating", "morphing");
    const cardAnim = card.animate([
      { transform: cardTransformFor(from, to) },
      { transform: "translate(0px, 0px) scale(1, 1)" },
    ], {
      duration: MOTION.duration,
      easing: MOTION.emphasized,
      fill: "both",
    });
    animations.push(cardAnim);
    if (ghost) {
      const ghostAnim = ghost.animate([
        { transform: "translate(0px, 0px) scale(1, 1)" },
        { transform: ghostTransformFor(from, to) },
      ], {
        duration: MOTION.duration,
        easing: MOTION.emphasized,
        fill: "both",
      });
      // The source label/icon leaves first so it never overlaps the card text
      // while the pill surface itself keeps flying and fades slightly later.
      // The card content underneath never fades separately: the whole card is
      // already moving as one object.
      const clone = ghost.querySelector(".volume-source-clone");
      if (clone) {
        for (const child of clone.children) {
          animations.push(child.animate(
            [{ opacity: 1 }, { opacity: 0 }],
            { duration: MOTION.sourceLabelOutDuration, easing: MOTION.contentOut, fill: "both" },
          ));
        }
      }
      // The two component surfaces cross-dissolve over the full 500 ms; a
      // short 90 ms label/icon hand-off keeps the old pill text from sitting
      // on top of the incoming card content.
      const ghostFade = ghost.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: MOTION.duration, easing: "linear", fill: "both" },
      );
      animations.push(ghostAnim, ghostFade);
    }
    const scrimAnim = scrim.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: MOTION.duration, easing: MOTION.emphasized, fill: "both" },
    );
    animations.push(scrimAnim);
    Promise.allSettled([cardAnim.finished]).then(() => {
      if (!open || token !== openToken) return;
      cancelAnimations();
      removeGhost();
      layer.classList.remove("animating", "opening", "morphing");
      openReady = true;
      if (closeQueued) {
        closeQueued = false;
        closePanel();
        return;
      }
      focusDialog();
    });
  }

  function finalizeClose() {
    openReady = false;
    closeQueued = false;
    cancelAnimations();
    removeGhost();
    layer.classList.add("hidden");
    layer.classList.remove("animating", "opening", "closing", "morphing");
    layer.style.pointerEvents = "";
    layer.setAttribute("aria-hidden", "true");
    root.classList.remove("volume-open");
    scrim.style.opacity = "";
    card.style.transform = "";
    device.classList.remove("dragging", "show-value");
    hideSource(false);
    if (sourceEl) sourceEl.setAttribute("aria-expanded", "false");
    const restore = sourceEl;
    sourceEl = null;
    contextSession = null;
    if (restore && restore.isConnected && typeof restore.focus === "function") {
      try { restore.focus({ preventScroll: true }); } catch (e) {}
    }
  }

  function forceClose() {
    if (!open) return;
    open = false;
    openReady = false;
    closeQueued = false;
    openToken += 1;
    finalizeClose();
  }

  function cancelDrag() {
    if (!drag) return;
    const pointerId = drag.pointerId;
    drag = null;
    clearTimeout(sendTimer);
    sendTimer = 0;
    try {
      if (slider.hasPointerCapture(pointerId)) slider.releasePointerCapture(pointerId);
    } catch (e) {}
    device.classList.remove("dragging");
  }

  function closePanel() {
    if (!open) return;
    // DialogTransitionAnimator queues a dismiss requested during the launch
    // animation and runs it once the launch finishes.
    if (!openReady) {
      closeQueued = true;
      return;
    }
    open = false;
    if (drag) {
      const value = Number(slider.getAttribute("aria-valuenow")) || 0;
      cancelDrag();
      commitVolume(value);
    }
    const token = ++openToken;
    const from = sourceBox();
    const to = targetBox();
    cancelAnimations();
    removeGhost();
    if (!from || reduceMotion) {
      finalizeClose();
      return;
    }
    layer.classList.add("closing", "animating");
    layer.style.pointerEvents = "none";
    const ghost = createGhost(from);
    if (ghost) layer.classList.add("morphing");
    const cardAnim = card.animate([
      { transform: "translate(0px, 0px) scale(1, 1)" },
      { transform: cardTransformFor(from, to) },
    ], {
      duration: MOTION.duration,
      easing: MOTION.emphasized,
      fill: "both",
    });
    animations.push(cardAnim);
    if (ghost) {
      const ghostAnim = ghost.animate([
        { transform: ghostTransformFor(from, to) },
        { transform: "translate(0px, 0px) scale(1, 1)" },
      ], {
        duration: MOTION.duration,
        easing: MOTION.emphasized,
        fill: "both",
      });
      // Cross-dissolve the card surface into the source pill surface for the
      // whole shrink, so the card never snaps to the pill colour only once it
      // reaches the media card. The label/icon itself joins later (the AOSP
      // contentAfterFadeIn window) to avoid two text layers crossing for long.
      const ghostFade = ghost.animate(
        [{ opacity: 0 }, { opacity: 1 }],
        { duration: MOTION.duration, easing: "linear", fill: "both" },
      );
      animations.push(ghostAnim, ghostFade);
      const clone = ghost.querySelector(".volume-source-clone");
      if (clone) {
        for (const child of clone.children) {
          animations.push(child.animate(
            [{ opacity: 0 }, { opacity: 1 }],
            {
              duration: MOTION.contentInDuration,
              delay: MOTION.contentInDelay,
              easing: MOTION.contentIn,
              fill: "both",
            },
          ));
        }
      }
    }
    const scrimAnim = scrim.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: MOTION.duration, easing: MOTION.emphasized, fill: "both" },
    );
    animations.push(scrimAnim);
    Promise.allSettled([cardAnim.finished]).then(() => {
      if (token !== openToken) return;
      finalizeClose();
    });
  }

  function focusDialog() {
    const target = (slider && slider.tabIndex >= 0) ? slider : done;
    if (target && typeof target.focus === "function") {
      try { target.focus({ preventScroll: true }); } catch (e) {}
    }
  }

  function openPanel(options) {
    if (open) {
      if (options && options.source) sourceEl = options.source;
      if (options && "session" in options) contextSession = options.session || null;
      renderHeader();
      return;
    }
    const opts = options && typeof options === "object" ? options : {};
    sourceEl = opts.source || null;
    contextSession = opts.session || null;
    beginOpen();
  }

  // ---------------------------------------------------------------- slider
  function valueAtX(clientX) {
    const rect = drag ? drag.rect : slider.getBoundingClientRect();
    const p = (clientX - rect.left) / Math.max(1, rect.width);
    return clampVolume(Math.min(1, Math.max(0, p)) * 100);
  }

  function beginDrag(event) {
    if (!open || !audio.available || drag) return;
    if (event.button != null && event.button > 0) return;
    drag = {
      pointerId: event.pointerId,
      rect: slider.getBoundingClientRect(),
    };
    clearTimeout(valueFlashTimer);
    device.classList.remove("show-value");
    device.classList.add("dragging");
    if (event.pointerType !== "touch") {
      try { slider.setPointerCapture(event.pointerId); } catch (e) {}
    }
    event.preventDefault();
    const v = valueAtX(event.clientX);
    setDragValue(v);
    queueVolume(v);
  }

  function moveDrag(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    const v = valueAtX(event.clientX);
    if (v === Number(slider.getAttribute("aria-valuenow"))) return;
    setDragValue(v);
    queueVolume(v);
  }

  function endDrag(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const pointerId = drag.pointerId;
    const value = Number(slider.getAttribute("aria-valuenow")) || 0;
    drag = null;
    try {
      if (slider.hasPointerCapture(pointerId)) slider.releasePointerCapture(pointerId);
    } catch (e) {}
    device.classList.remove("dragging");
    audio.volume = value;
    if (value > 0) audio.muted = false;
    commitVolume(value);
    applyVolumeVisual();
    slider.setAttribute("aria-valuenow", String(value));
    slider.setAttribute("aria-valuetext", `${value}%`);
  }

  function nudge(delta) {
    if (!open || !audio.available) return;
    const current = Number(slider.getAttribute("aria-valuenow")) || audio.volume;
    const next = clampVolume(current + delta);
    if (next === current) return;
    setDragValue(next);
    device.classList.remove("dragging");
    audio.volume = next;
    if (next > 0) audio.muted = false;
    commitVolume(next);
    flashValue();
    renderIcon();
    slider.setAttribute("aria-valuenow", String(next));
    slider.setAttribute("aria-valuetext", `${next}%`);
  }

  slider.addEventListener("pointerdown", beginDrag);
  slider.addEventListener("pointermove", moveDrag);
  slider.addEventListener("pointerup", endDrag);
  slider.addEventListener("pointercancel", endDrag);
  slider.addEventListener("lostpointercapture", (event) => {
    if (drag && event.pointerId === drag.pointerId) endDrag(event);
  });
  slider.addEventListener("keydown", (event) => {
    if (!open) return;
    let delta = 0;
    switch (event.key) {
      case "ArrowLeft": case "ArrowDown": delta = -5; break;
      case "ArrowRight": case "ArrowUp": delta = 5; break;
      case "PageDown": delta = -10; break;
      case "PageUp": delta = 10; break;
      case "Home": nudge(-100); event.preventDefault(); return;
      case "End": nudge(100); event.preventDefault(); return;
      default: return;
    }
    event.preventDefault();
    nudge(delta);
  });

  // ---------------------------------------------------------------- events / dialog
  btnVolume.addEventListener("click", (event) => {
    event.stopPropagation();
    openPanel({ source: btnVolume });
  });
  done.addEventListener("click", () => closePanel());
  scrim.addEventListener("click", () => closePanel());
  layer.addEventListener("pointerdown", (event) => {
    if (event.target === layer || event.target === scrim) {
      event.preventDefault();
      closePanel();
    }
  });

  window.addEventListener("keydown", (event) => {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      closePanel();
      return;
    }
    if (event.key === "Tab") {
      const focusable = [slider, done].filter((node) => node && node.tabIndex >= 0 && !node.disabled);
      if (!focusable.length) { event.preventDefault(); return; }
      const index = focusable.indexOf(document.activeElement);
      if (index < 0) {
        event.preventDefault();
        focusable[0].focus();
        return;
      }
      if (event.shiftKey && index === 0) {
        event.preventDefault();
        focusable[focusable.length - 1].focus();
      } else if (!event.shiftKey && index === focusable.length - 1) {
        event.preventDefault();
        focusable[0].focus();
      }
    }
  }, true);

  function onAudioUpdate(next) {
    if (drag) {
      // The endpoint is still catching up with the drag; keep the finger's
      // value in the UI, but update the icon state.
      if (next && typeof next === "object") {
        audio.muted = Boolean(next.muted);
        renderIcon();
      }
      return;
    }
    // A poll may have moved the endpoint independently (hardware keys,
    // another app). Allow the next gesture to send the same percentage again.
    lastSentVolume = -1;
    applyAudio(next);
  }

  if (api.lock && typeof api.lock.onState === "function") {
    api.lock.onState((lock) => { if (!lock || !lock.locked) forceClose(); });
  }
  if (typeof MutationObserver === "function") {
    // The lock theme (light/dark) can change while the card is open; rebuild
    // the artwork-derived scheme for the new mode.
    new MutationObserver(() => {
      if (!open) return;
      applyCardPalette(headerSession());
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }

  window.addEventListener("resize", () => {
    if (open && !drag) applyVolumeVisual();
  });

  // ---------------------------------------------------------------- initialize
  Promise.resolve(api.audio.get()).then(applyAudio).catch(() => {});
  if (typeof api.audio.onUpdated === "function") api.audio.onUpdated(onAudioUpdate);
  if (api.media) {
    Promise.resolve(api.media.list()).then(applyMedia).catch(() => {});
    if (typeof api.media.onUpdated === "function") api.media.onUpdated(applyMedia);
  }
  applyVolumeVisual();

  window.ILockVolumePanel = {
    open: openPanel,
    close: closePanel,
    toggle(options) {
      if (open) closePanel();
      else openPanel(options);
    },
    isOpen() { return open; },
  };
})();
