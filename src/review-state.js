class ReviewState {
  constructor() {
    this.files = new Map();
    this.checked = new Map();
  }

  update(snapshot) {
    const changed = this.files.size !== snapshot.length ||
      snapshot.some(file => this.files.get(file.path)?.fingerprint !== file.fingerprint);
    if (!changed) return false;

    this.files = new Map(snapshot.map(file => [file.path, file]));
    for (const [file, fingerprint] of this.checked) {
      if (this.files.get(file)?.fingerprint !== fingerprint) this.checked.delete(file);
    }
    return true;
  }

  setChecked(entries, checked) {
    for (const entry of entries) {
      const current = this.files.get(entry?.path);
      if (!current || current.fingerprint !== entry.fingerprint) continue;
      if (checked) this.checked.set(current.path, current.fingerprint);
      else this.checked.delete(current.path);
    }
  }

  getChecks() {
    return [...this.checked.keys()];
  }
}

module.exports = { ReviewState };
