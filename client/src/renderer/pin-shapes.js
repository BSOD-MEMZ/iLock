"use strict";
/**
 * LineageOS 22.2 / Android 15 PIN dot shapes.
 *
 * The six shape-morph drawables are ported verbatim from
 * packages/SystemUI/res/drawable/pin_dot_shape_{1..6}_avd.xml (see
 * pin-shapes-data.js, generated from the LineageOS source tree). Android runs
 * them as AnimatedVectorDrawable; here the same vector layers and the very same
 * objectAnimator timings are rendered with SVG SMIL. That keeps the two-layer
 * pin-dot construction (a morphing silhouette plus the four-lobed, concave
 * "clover" layer) instead of the round blobs an approximation produces.
 */
(function () {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const AVDS = (window.ILOCK_PIN_AVDS && Array.isArray(window.ILOCK_PIN_AVDS.shapes))
    ? window.ILOCK_PIN_AVDS.shapes
    : [];
  /** @param {number|string} n */
  const num = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return "0";
    return String(Math.round(v * 10000) / 10000);
  };
  const node = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v != null) el.setAttribute(k, String(v));
    }
    return el;
  };
  /** Android pathInterpolator data → SMIL keySplines (four bezier controls). */
  function spline(easing) {
    const m = /cubic-bezier\(([^)]+)\)/.exec(String(easing || ""));
    if (!m) return null;
    const values = m[1].split(",").map((v) => Number(v.trim()));
    if (values.length !== 4 || values.some((v) => !Number.isFinite(v))) return null;
    return values.map((v) => String(v)).join(" ");
  }
  /**
   * Animate one property with the exact AVD start offset/duration/interpolator.
   * Each objectAnimator becomes its own SMIL animation, started by a small
   * requestAnimationFrame scheduler after the SVG has been inserted. Sequential
   * animations on the same attribute are later in the SMIL sandwich and replace
   * the frozen earlier value.
   */
  function animation(target, attrs) {
    const anim = node(target, Object.assign({ begin: "indefinite", fill: "freeze" }, attrs));
    return anim;
  }

  /**
   * Build the SVG for one AVD. Returns {svg, jobs}.
   * jobs: [{start, node}] with start in ms relative to insertion.
   */
  function buildFromAvd(avd, animate) {
    const svg = node("svg", { viewBox: "0 0 30 30", "aria-hidden": "true", focusable: "false", class: "pin-shape-svg" });
    if (!avd) return { svg, jobs: [] };
    const groups = avd.groups || [];
    const groupByName = new Map();
    const pathByName = new Map();
    for (const g of groups) {
      // Android VectorDrawable group matrix:
      //   translate(tx + px, ty + py) * rotate(r) * scale(sx, sy) * translate(-px, -py)
      // Two nested scale groups keep scaleX and scaleY independently
      // animatable (SMIL animateTransform replaces the transform attribute).
      const outer = node("g", { transform: `translate(${num(g.tx)} ${num(g.ty)})` });
      const pivot = node("g", { transform: `translate(${num(g.px)} ${num(g.py)})` });
      const sx = node("g", { transform: `scale(${num(g.scaleX)} 1)` });
      const sy = node("g", { transform: `scale(1 ${num(g.scaleY)})` });
      const inv = node("g", { transform: `translate(${num(-g.px)} ${num(-g.py)})` });
      const path = node("path", {
        d: g.path.data,
        fill: "currentColor",
        "fill-opacity": num(g.path.fillAlpha),
        "fill-rule": g.path.fillType === "evenOdd" ? "evenodd" : "nonzero",
      });
      inv.append(path);
      sy.append(inv);
      sx.append(sy);
      pivot.append(sx);
      outer.append(pivot);
      svg.append(outer);
      groupByName.set(g.name, { sx, sy });
      pathByName.set(g.path.name, path);
    }

    const anims = avd.anims || [];
    if (!animate) {
      // Reduced-motion / instant path: evaluate the AVD at its end state. An
      // AnimatedVectorDrawable keeps its final animated values, so the filled
      // dot is the filled circle (and the delete AVD ends as the empty ring).
      for (const a of anims) {
        const group = groupByName.get(a.target);
        const path = pathByName.get(a.target);
        if (group && a.property === "scaleX") group.sx.setAttribute("transform", `scale(${num(a.to)} 1)`);
        else if (group && a.property === "scaleY") group.sy.setAttribute("transform", `scale(1 ${num(a.to)})`);
        else if (path && a.property === "pathData") path.setAttribute("d", a.to);
        else if (path && a.property === "fillAlpha") path.setAttribute("fill-opacity", num(a.to));
      }
      return { svg, jobs: [] };
    }

    const jobs = [];
    for (const a of anims) {
      const group = groupByName.get(a.target);
      const path = pathByName.get(a.target);
      let el = null;
      let attrs = null;
      let animTag = "animate";
      if (path && a.property === "pathData") {
        el = path;
        attrs = { attributeName: "d", from: a.from, to: a.to };
      } else if (path && a.property === "fillAlpha") {
        el = path;
        attrs = { attributeName: "fill-opacity", from: num(a.from), to: num(a.to) };
      } else if (group && a.property === "scaleX") {
        el = group.sx;
        animTag = "animateTransform";
        attrs = {
          attributeName: "transform", type: "scale",
          from: `${num(a.from)} 1`, to: `${num(a.to)} 1`,
        };
      } else if (group && a.property === "scaleY") {
        el = group.sy;
        animTag = "animateTransform";
        attrs = {
          attributeName: "transform", type: "scale",
          from: `1 ${num(a.from)}`, to: `1 ${num(a.to)}`,
        };
      }
      if (!el) continue;
      if (!animate) continue;
      // Duration 0 means an instantaneous state swap at startOffset.
      const dur = Math.max(1, Number(a.duration) || 1);
      attrs.dur = `${dur / 1000}s`;
      const splineValue = spline(a.easing);
      if (splineValue) {
        attrs.calcMode = "spline";
        attrs.keyTimes = "0;1";
        attrs.keySplines = splineValue;
      }
      const anim = animation(animTag, attrs);
      el.append(anim);
      jobs.push({ start: Number(a.start) || 0, node: anim });
    }
    return { svg, jobs };
  }

  /**
   * Start every SMIL job at its AVD startOffset. Time zero jobs are begun
   * synchronously, before the browser gets a chance to paint.
   */
  function schedule(svg, jobs) {
    if (!jobs.length) return;
    const sorted = jobs.slice().sort((a, b) => a.start - b.start);
    let index = 0;
    let raf = 0;
    let cancelled = false;
    const t0 = performance.now();
    const begin = (job) => {
      try { job.node.beginElement(); } catch (e) { /* detached */ }
    };
    const tick = (now) => {
      if (cancelled) return;
      while (index < sorted.length && (now - t0) >= sorted[index].start) {
        begin(sorted[index]);
        index += 1;
      }
      if (index < sorted.length) raf = requestAnimationFrame(tick);
      else raf = 0;
    };
    // Time-zero animations must start before the next paint.
    tick(performance.now());
    if (index < sorted.length) raf = requestAnimationFrame(tick);
    svg._ilockStop = () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
  }

  /** Shape order for the dynamic (non-hinting) PIN indicator. */
  function shuffleOrder() {
    const order = AVDS.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
  }

  function stopSlot(slot) {
    if (slot && slot._ilockSvg && typeof slot._ilockSvg._ilockStop === "function") slot._ilockSvg._ilockStop();
  }

  /** Replace a slot with the empty ring (pin_dot_avd). */
  function setEmpty(slot) {
    if (!slot) return;
    stopSlot(slot);
    slot.textContent = "";
    const svg = node("svg", { viewBox: "0 0 30 30", "aria-hidden": "true", focusable: "false", class: "pin-shape-svg" });
    const circle = node("circle", {
      cx: "15", cy: "15", r: "4", fill: "none",
      stroke: "currentColor", "stroke-width": "2",
    });
    svg.append(circle);
    slot.append(svg);
    slot._ilockSvg = svg;
  }

  /**
   * Replace the contents of a pin-dot slot with one AOSP shape.
   * @param {HTMLElement} slot
   * @param {number} shapeIndex index into ILOCK_PIN_AVDS.shapes
   * @param {boolean} animate
   */
  function setDot(slot, shapeIndex, animate = true) {
    if (!slot) return;
    stopSlot(slot);
    slot.textContent = "";
    const avd = AVDS[shapeIndex % AVDS.length];
    const built = buildFromAvd(avd, animate);
    slot.append(built.svg);
    slot._ilockSvg = built.svg;
    if (animate) schedule(built.svg, built.jobs);
  }

  /**
   * Replace a slot with pin_dot_delete_avd: the full filled dot shrinks while
   * the hollow ring grows and its fill fades in, exactly as PinShapeHintingView
   * does when a digit is deleted. The final frame is the empty ring; it is the
   * same drawable state the slot will show until the next digit overwrites it.
   */
  function setDelete(slot, animate = true) {
    if (!slot) return;
    stopSlot(slot);
    slot.textContent = "";
    const avd = window.ILOCK_PIN_AVDS && window.ILOCK_PIN_AVDS.delete;
    if (!avd) { setEmpty(slot); return; }
    const built = buildFromAvd(avd, animate);
    slot.append(built.svg);
    slot._ilockSvg = built.svg;
    if (animate) schedule(built.svg, built.jobs);
  }

  function shapeCount() { return AVDS.length; }

  window.ILockPinShapes = { shapeCount, shuffleOrder, setEmpty, setDot, setDelete };
})();
