const { createHash, randomUUID } = require('node:crypto');
const { parseHunks, hunkBlocks, unchangedLineNumber } = require('../reviewer/patch');

function lineHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function noteAnchors(hunks) {
  const anchors = [];
  for (const hunk of hunks) {
    for (const { removed, added } of hunkBlocks(hunk.rows)) {
      if (!added) continue;
      for (const row of removed.slice(added.length)) {
        anchors.push({ side: 'old', line: row.left, hash: lineHash(row.text) });
      }
      if (!added.length) continue;

      const start = removed[0]?.left ?? added[0].before;
      const end = removed.length ? removed.at(-1).left + 1 : start;
      const matches = new Map();
      for (const [offset, row] of added.entries()) {
        const hash = lineHash(row.text);
        if (!matches.has(hash)) matches.set(hash, []);
        const copies = matches.get(hash);
        const anchor = {
          side: 'new', line: row.right, hash, start, end, offset, size: added.length,
          occurrence: copies.length, copies: 1
        };
        copies.push(anchor);
        anchors.push(anchor);
      }
      for (const copies of matches.values()) {
        for (const anchor of copies) anchor.copies = copies.length;
      }
    }
  }
  return anchors;
}

function relocate(anchor, candidates) {
  const matches = candidates.filter(other => other.side === anchor.side && other.hash === anchor.hash);
  if (anchor.side === 'old') return matches.find(other => other.line === anchor.line);

  // The range in HEAD stays fixed when edits elsewhere shift the working line numbers.
  const sameRange = matches.filter(other => other.start === anchor.start && other.end === anchor.end);
  const sameSize = sameRange.filter(other => other.size === anchor.size);
  if (sameSize.length) return sameSize.find(other => other.offset === anchor.offset);
  if (sameRange.length === anchor.copies) return sameRange[anchor.occurrence];
  if (sameRange.length || anchor.copies > 1) return undefined;

  // If a neighboring edit joins or splits a change block, only keep an unambiguous match.
  const overlapping = matches.filter(other => other.start <= anchor.end && other.end >= anchor.start);
  if (overlapping.length === 1) return overlapping[0];
}

function listOrder(a, b) {
  return a.path.localeCompare(b.path) || a.line - b.line || a.side.localeCompare(b.side);
}

class ReviewNotes {
  constructor(saved) {
    this.revision = saved?.revision;
    this.notes = new Map((saved?.notes || []).map(note => [note.id, note]));
  }

  update(revision, files) {
    if (revision !== this.revision) {
      this.revision = revision;
      return this.clear();
    }

    let changed = false;
    const hunksByPath = new Map();
    const anchorsByPath = new Map();
    for (const [id, note] of this.notes) {
      const file = files.get(note.path) || [...files.values()].find(candidate =>
        candidate.status === 'R' && candidate.previousPath === note.sourcePath) ||
        (note.anchor.baseLine && files.get(note.sourcePath));
      const filePath = file?.path || note.sourcePath;
      if (file && !hunksByPath.has(filePath)) hunksByPath.set(filePath, parseHunks(file.hunks));
      let anchor;
      if (note.anchor.baseLine) {
        const baseLine = note.anchor.baseLine;
        const hunks = hunksByPath.get(filePath);
        let line = baseLine;
        if (file) line = (hunks.length || file.baseBlob) ? unchangedLineNumber(hunks, baseLine) : undefined;
        if (line !== undefined) anchor = { ...note.anchor, line };
      } else if (file) {
        if (!anchorsByPath.has(filePath)) anchorsByPath.set(filePath, noteAnchors(hunksByPath.get(filePath)));
        anchor = relocate(note.anchor, anchorsByPath.get(filePath));
      }
      if (!anchor) {
        this.notes.delete(id);
        changed = true;
      } else if (filePath !== note.path || Object.keys(anchor).some(key => anchor[key] !== note.anchor[key])) {
        this.notes.set(id, { ...note, path: filePath, anchor });
        changed = true;
      }
    }
    return changed;
  }

  save(files, message, baseLineCount = 0) {
    const comment = typeof message.comment === 'string' ? message.comment.trim() : '';
    if (message.revision !== this.revision || !comment || comment.length > 4000) return false;

    if (message.id) {
      const note = this.notes.get(message.id);
      if (!note) return false;
      this.notes.set(note.id, { ...note, comment });
      return true;
    }

    const file = files.get(message.path);
    if (!file || file.fingerprint !== message.fingerprint) return false;
    const hunks = parseHunks(file.hunks);
    let anchor;
    if (Number.isSafeInteger(message.baseLine) && message.baseLine > 0) {
      const { baseLine, line, side } = message;
      const visibleContext = hunks.some(hunk => hunk.rows.some(row =>
        row.kind === 'context' && row.left === baseLine));
      if (side === 'new' && (visibleContext || baseLine <= baseLineCount) &&
          unchangedLineNumber(hunks, baseLine) === line) anchor = { side, line, baseLine };
    } else {
      anchor = noteAnchors(hunks).find(other => other.side === message.side && other.line === message.line);
    }
    if (!anchor) return false;

    const existing = [...this.notes.values()].find(note =>
      note.path === file.path && note.anchor.side === anchor.side && note.anchor.line === anchor.line);
    const id = existing?.id || randomUUID();
    this.notes.set(id, {
      id, path: file.path, sourcePath: file.previousPath || file.path, anchor, comment
    });
    return true;
  }

  delete(id) {
    return this.notes.delete(id);
  }

  clear() {
    const changed = this.notes.size > 0;
    this.notes.clear();
    return changed;
  }

  list() {
    return [...this.notes.values()].map(({ id, path, anchor, comment }) =>
      ({ id, path, side: anchor.side, line: anchor.line, comment })).sort(listOrder);
  }

  format() {
    return this.list().map(({ path, line, comment }) =>
      `${path.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}:${line} - ${comment.replace(/\s*\r?\n\s*/g, ' ')}`).join('\n');
  }

  savedState() {
    if (this.notes.size) return { revision: this.revision, notes: [...this.notes.values()] };
  }
}

module.exports = { ReviewNotes };
