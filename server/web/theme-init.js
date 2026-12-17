/* Applies the saved admin-panel appearance before first paint. The inline
 * version is blocked by the server's script-src 'self' CSP. */
(() => {
  "use strict";
  try {
    const saved = localStorage.getItem("ilock.theme");
    if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
  } catch (e) {}
})();
