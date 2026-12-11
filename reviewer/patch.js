function parseHunks(patch) {
  const hunks = [];
  let hunk;
  let left = 0;
  let right = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) hunk = undefined;
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match) {
      const oldCount = Number(match[2] ?? 1);
      const newCount = Number(match[4] ?? 1);
      // An empty range starts after the line specified in the patch header.
      left = Number(match[1]) + (oldCount === 0 ? 1 : 0);
      right = Number(match[3]) + (newCount === 0 ? 1 : 0);
      hunk = {
        label: line, rows: [],
        oldStart: left, oldEnd: left + oldCount, newStart: right, newEnd: right + newCount
      };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    const text = line.slice(1).replace(/\r$/, '');
    if (line[0] === ' ') hunk.rows.push({ kind: 'context', left: left++, right: right++, text });
    else if (line[0] === '-') hunk.rows.push({ kind: 'removed', left: left++, text });
    else if (line[0] === '+') hunk.rows.push({ kind: 'added', right: right++, before: left, text });
    else if (line[0] === '\\') hunk.rows.push({ kind: 'note', text: text.trim() });
  }
  return hunks;
}

function* hunkBlocks(rows) {
  for (let cursor = 0; cursor < rows.length;) {
    if (rows[cursor].kind === 'context') {
      yield { context: rows[cursor++] };
      continue;
    }
    const removed = [];
    const added = [];
    const notes = new Set();
    while (cursor < rows.length && rows[cursor].kind !== 'context') {
      const row = rows[cursor++];
      if (row.kind === 'removed') removed.push(row);
      else if (row.kind === 'added') added.push(row);
      else notes.add(row.text);
    }
    yield { removed, added, notes };
  }
}

function unchangedLineNumber(hunks, baseLine) {
  let offset = 0;
  for (const hunk of hunks) {
    if (baseLine < hunk.oldStart) break;
    if (baseLine < hunk.oldEnd) {
      return hunk.rows.find(row => row.kind === 'context' && row.left === baseLine)?.right;
    }
    offset = hunk.newEnd - hunk.oldEnd;
  }
  return baseLine + offset;
}

if (typeof module !== 'undefined') module.exports = { parseHunks, hunkBlocks, unchangedLineNumber };
