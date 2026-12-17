"use strict";
/** JSON file storage with an atomic write; safe for concurrent main-process use. */
const fs = require("fs");
const path = require("path");

class JsonStore {
  constructor(file, defaults = {}) {
    this.file = file;
    this.defaults = defaults;
    this.data = this._load();
    this._timer = null;
  }
  _load() {
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return Object.assign(JSON.parse(JSON.stringify(this.defaults)), parsed);
    } catch (e) {}
    return JSON.parse(JSON.stringify(this.defaults));
  }
  get() { return this.data; }
  set(patch) {
    Object.assign(this.data, patch);
    this.save();
    return this.data;
  }
  replace(data) {
    this.data = data && typeof data === "object" ? data : JSON.parse(JSON.stringify(this.defaults));
    this.save();
    return this.data;
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.warn("[store] save failed:", e.message);
    }
  }
}

module.exports = { JsonStore };
