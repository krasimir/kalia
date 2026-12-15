/* global acquireVsCodeApi, parseHunks, hunkBlocks */
const vscode = acquireVsCodeApi();
const tree = document.querySelector('#tree');
const diff = document.querySelector('#diff');
const diffStatus = document.querySelector('#diff-status');
const diffStatusText = document.querySelector('#diff-status-text');
const swapBranches = document.querySelector('#swap-branches');
const progress = document.querySelector('#progress');
const changeStats = document.querySelector('#change-stats');
const comparisonLabel = document.querySelector('#comparison-label');
const refreshButton = document.querySelector('#refresh');
const layoutButtons = document.querySelectorAll('.layout-options button');
const sidebarButtons = document.querySelectorAll('.sidebar-options button');
const filesView = document.querySelector('#files-view');
const notesView = document.querySelector('#notes-view');
const notesList = document.querySelector('#notes-list');
const notesFeedback = document.querySelector('#notes-feedback');
const copyNotes = document.querySelector('#copy-notes');
const clearNotes = document.querySelector('#clear-notes');
const noteEditor = document.querySelector('#note-editor');
const noteLocation = document.querySelector('#note-location');
const noteText = document.querySelector('#note-text');
const deleteNote = document.querySelector('#delete-note');
const gitBranch = document.querySelector('#git-branch');
const gitChanges = document.querySelector('#git-changes');
const gitActions = document.querySelector('#git-actions');
const gitActionButtons = gitActions.querySelectorAll('button');
const gitPushOnly = document.querySelector('#git-push-only');
const gitPushCount = document.querySelector('#git-push-count');
const gitForm = document.querySelector('#git-form');
const gitMessage = document.querySelector('#git-message');
const gitTarget = document.querySelector('#git-target');
const gitSubmit = document.querySelector('#git-submit');
const gitCancel = document.querySelector('#git-cancel');
const gitAvailability = document.querySelector('#git-availability');
const gitFeedback = document.querySelector('#git-feedback');
const savedState = vscode.getState();
const collapsed = new Set(savedState?.collapsed || []);
const expandedFiles = new Set(savedState?.expandedFiles || []);
const sections = new Map();
const fileContexts = new Map();
const fileBySection = new WeakMap();
const targetByButton = new WeakMap();
const numberFormat = new Intl.NumberFormat();
let layout = savedState?.layout === 'inline' ? 'inline' : 'split';
let sidebar = savedState?.sidebar === 'notes' ? 'notes' : 'files';
let gitRepo = '';
let gitState;
let gitDraft;
let gitBusy = false;
let gitPending = false;
let gitError = '';
let notesByLine = new Map();
let draft;
let revision;
let files = [];
let checked = new Set();
let failure = '';
let loaded = false;
let branches;

const statuses = {
  A: 'Added', C: 'Copied', D: 'Deleted', M: 'Modified', R: 'Renamed', T: 'Type changed', U: 'Unmerged'
};

function saveState() {
  vscode.setState({ collapsed: [...collapsed], expandedFiles: [...expandedFiles], layout, sidebar });
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function lineKey({ path, side, line }) {
  return JSON.stringify([path, side, line]);
}

function locationText({ path, line }) {
  return `${path}:${line}`;
}

function selectSidebar(view) {
  sidebar = view;
  filesView.hidden = view !== 'files';
  notesView.hidden = view !== 'notes';
  for (const button of sidebarButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.sidebar === view));
  }
  vscode.postMessage({ type: 'git-view', visible: view === 'files' });
}

function renderGit() {
  const busy = gitBusy || gitPending;
  const branch = gitState ? gitState.branch || 'Detached HEAD' : gitError ? 'Unavailable' : 'Loading…';
  gitBranch.textContent = branch;
  const { stagedFiles, unpushedCommits, push } = gitState || {};
  const changes = [];
  if (stagedFiles) changes.push(`${stagedFiles} staged`);
  if (unpushedCommits) changes.push(`${unpushedCommits} unpushed`);
  const summary = changes.join(' · ');
  if (gitChanges.textContent !== summary) gitChanges.textContent = summary;
  gitBranch.title = [gitRepo && `Repo: ${gitRepo}`, `Branch: ${branch}`].filter(Boolean).join('\n');

  gitForm.hidden = !gitDraft;
  gitActions.hidden = Boolean(gitDraft);
  gitPushOnly.hidden = !push || !unpushedCommits;
  const pushLabel = gitPushOnly.hidden ? '' : `Push ${numberFormat.format(unpushedCommits)} ${unpushedCommits === 1 ? 'commit' : 'commits'} to ${push.remote}/${push.branch}`;
  gitPushOnly.title = pushLabel;
  gitPushOnly.setAttribute('aria-label', pushLabel);
  gitPushCount.textContent = gitPushOnly.hidden ? '' : numberFormat.format(unpushedCommits);
  for (const button of gitActionButtons) {
    button.disabled = !gitState || busy || button.hidden || (button.dataset.gitAction === 'push' && !push);
  }

  const targetsPush = gitDraft?.action === 'push';
  const changed = gitDraft && gitState && (gitDraft.branch !== gitState.branch || (targetsPush &&
    (gitDraft.push.remote !== gitState.push?.remote || gitDraft.push.branch !== gitState.push?.branch)));
  gitTarget.hidden = !targetsPush;
  gitTarget.textContent = targetsPush ? `Push to ${gitDraft.push.branch} on ${gitDraft.push.remote}` : '';
  gitSubmit.textContent = targetsPush ? 'Stage, Commit and Push' : 'Stage and Commit';
  gitSubmit.disabled = !gitState || busy || Boolean(changed) || !gitMessage.value.trim();
  gitMessage.disabled = busy;
  gitCancel.disabled = busy;
  gitAvailability.textContent = gitError || (changed ? 'The branch or push destination changed. Cancel and reopen this action.' :
    !gitDraft ? gitState?.pushReason || '' : '');
}

function submitGit(request) {
  gitPending = true;
  gitFeedback.textContent = '';
  vscode.postMessage({ type: 'git-action', ...request });
  renderGit();
}

function closeGitForm() {
  gitDraft = undefined;
  gitMessage.value = '';
  renderGit();
}

function submitWithShortcut(event) {
  const primaryModifier = event.metaKey || event.ctrlKey;
  const saveWithS = primaryModifier && !event.shiftKey && event.key.toLowerCase() === 's';
  const saveWithEnter = !primaryModifier && event.shiftKey && event.key === 'Enter';
  if ((!saveWithS && !saveWithEnter) || event.altKey || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) event.currentTarget.requestSubmit();
}

function closeEditor() {
  draft = undefined;
  noteEditor.hidden = true;
  noteText.value = '';
}

function openEditor(target) {
  const note = target.id ? target : notesByLine.get(lineKey(target));
  draft = note ? { id: note.id, revision } : { ...target, revision };
  selectSidebar('notes');
  saveState();
  notesFeedback.textContent = '';
  noteLocation.textContent = locationText(note || target);
  noteEditor.hidden = false;
  deleteNote.hidden = !note;
  noteText.value = note?.comment || '';
  noteText.focus();
}

function updateNoteButton(button) {
  const target = targetByButton.get(button);
  const hasNote = notesByLine.has(lineKey(target));
  button.classList.toggle('has-note', hasNote);
  button.textContent = hasNote ? '●' : '+';
  button.title = `${hasNote ? 'Edit' : 'Add'} note on ${locationText(target)}`;
  button.setAttribute('aria-label', button.title);
}

function lineNoteButton(target) {
  const button = element('button', 'line-note');
  button.type = 'button';
  targetByButton.set(button, target);
  updateNoteButton(button);
  button.addEventListener('click', () => openEditor(target));
  return button;
}

function renderNotes(notes) {
  notesByLine = new Map(notes.map(note => [lineKey(note), note]));
  document.querySelector('[data-sidebar="notes"]').textContent = `Notes (${notes.length})`;
  copyNotes.disabled = !notes.length;
  clearNotes.disabled = !notes.length;
  if (draft) {
    const current = draft.id && notes.find(note => note.id === draft.id);
    if (draft.revision !== revision || (draft.id && !current)) closeEditor();
    else if (current) noteLocation.textContent = locationText(current);
  }

  const list = element('ul', 'note-list');
  for (const note of notes) {
    const row = element('li');
    const entry = element('button', 'note-entry');
    entry.type = 'button';
    const location = element('span', 'note-location', locationText(note));
    location.title = location.textContent;
    entry.append(location, element('span', 'note-comment', note.comment));
    entry.addEventListener('click', () => {
      const section = sections.get(note.path);
      if (section) {
        section.open = true;
        populateSection(section);
        const change = [...section.querySelectorAll('.line-note')]
          .find(button => lineKey(targetByButton.get(button)) === lineKey(note));
        (change || section).scrollIntoView({ block: 'nearest' });
      }
      openEditor(note);
    });
    row.append(entry);
    list.append(row);
  }
  notesList.replaceChildren(notes.length ? list : element('p', 'empty', 'No notes yet. Use + next to a line in the diff.'));
  for (const button of diff.querySelectorAll('.line-note')) updateNoteButton(button);
}

function statusLabel(file) {
  const label = element('span', `status status-${file.status}`, file.status);
  label.title = statuses[file.status] || 'Changed';
  label.setAttribute('aria-label', label.title);
  return label;
}

function treeModel() {
  const root = { folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    const name = parts.pop();
    let folder = root;
    let folderPath = '';
    for (const part of parts) {
      folderPath = folderPath ? `${folderPath}/${part}` : part;
      if (!folder.folders.has(part)) {
        folder.folders.set(part, { name: part, path: folderPath, folders: new Map(), files: [] });
      }
      folder = folder.folders.get(part);
    }
    folder.files.push({ file, name });
  }
  return root;
}

function changeChecks(entries, value) {
  const section = document.activeElement?.closest('.file-header .check')?.closest('.diff-file');
  const nextCheck = section?.nextElementSibling?.querySelector('.file-header .check');
  for (const entry of entries) {
    if (value) checked.add(entry.path);
    else checked.delete(entry.path);
  }
  render();
  if (section && !section.isConnected) (nextCheck || diff).focus({ preventScroll: true });
  vscode.postMessage({
    type: 'check', checked: value,
    entries: entries.map(({ path, fingerprint }) => ({ path, fingerprint }))
  });
}

function checkbox(label, key, entries) {
  const input = element('input', 'check');
  input.type = 'checkbox';
  input.dataset.focus = key;
  input.setAttribute('aria-label', `Mark ${label} as reviewed`);
  const count = entries.filter(file => checked.has(file.path)).length;
  input.checked = count === entries.length;
  input.indeterminate = count > 0 && !input.checked;
  input.addEventListener('change', () => changeChecks(entries, input.checked));
  return input;
}

function gatherFiles(folder) {
  return [
    ...folder.files.map(item => item.file),
    ...[...folder.folders.values()].flatMap(gatherFiles)
  ];
}

function renderFolder(folder, isRoot = false) {
  const list = element('ul', isRoot ? 'file-list root-list' : 'file-list');
  const folders = [...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const child of folders) {
    const item = element('li');
    const row = element('div', 'file-row folder-row');
    const expanded = !collapsed.has(child.path);
    const toggle = element('button', 'tree-name folder-toggle');
    toggle.type = 'button';
    toggle.title = child.path;
    toggle.dataset.focus = `folder:${child.path}`;
    toggle.setAttribute('aria-expanded', String(expanded));
    const caret = element('span', 'caret', expanded ? '▾' : '▸');
    caret.setAttribute('aria-hidden', 'true');
    toggle.append(caret, element('span', 'name-text', child.name));
    toggle.addEventListener('click', () => {
      if (expanded) collapsed.add(child.path);
      else collapsed.delete(child.path);
      saveState();
      renderTree();
    });
    row.append(toggle, checkbox(child.path, `folder-check:${child.path}`, gatherFiles(child)));
    item.append(row);
    if (expanded) item.append(renderFolder(child));
    list.append(item);
  }

  for (const { file, name } of folder.files) {
    const item = element('li');
    const row = element('div', 'file-row');
    const isChecked = checked.has(file.path);
    row.classList.toggle('checked', isChecked);
    const nameNode = element(isChecked ? 'span' : 'button', 'tree-name file-name');
    nameNode.title = file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
    nameNode.append(element('span', 'file-icon', '≡'), element('span', 'name-text', name));
    if (!isChecked) {
      nameNode.type = 'button';
      nameNode.dataset.focus = `file:${file.path}`;
      nameNode.addEventListener('click', () => {
        const section = sections.get(file.path);
        if (!section) return;
        section.open = true;
        populateSection(section);
        section.scrollIntoView({ block: 'start' });
        section.querySelector('summary').focus({ preventScroll: true });
      });
    }
    row.append(nameNode, statusLabel(file), checkbox(file.path, `file-check:${file.path}`, [file]));
    item.append(row);
    list.append(item);
  }
  return list;
}

function renderTree() {
  const focused = tree.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined;
  const scroll = tree.scrollTop;
  tree.replaceChildren(renderFolder(treeModel(), true));
  tree.scrollTop = scroll;
  if (focused) {
    const target = [...tree.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focused);
    target?.focus({ preventScroll: true });
  }
}

function inlineChanges(before, after) {
  let start = 0;
  const limit = Math.min(before.length, after.length);
  while (start < limit && before[start] === after[start]) start++;
  let end = 0;
  while (end < limit - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  return [start, end];
}

function diffCell(className, lineNumbers, text, change, target) {
  const cell = element('div', `diff-cell ${className}`);
  lineNumbers.forEach((lineNumber, index) => {
    const gutter = element('span', 'line-number');
    const number = element('span', undefined, lineNumber ?? '');
    number.setAttribute('aria-hidden', 'true');
    gutter.append(number);
    if (target && (lineNumbers.length === 1 || index === (target.side === 'old' ? 0 : 1))) {
      gutter.append(lineNoteButton(target));
    }
    cell.append(gutter);
  });
  if (lineNumbers.length === 2) {
    const marker = className === 'added' ? '+' : className === 'removed' ? '−' : '';
    cell.append(element('span', 'line-marker', marker));
  }
  const code = element('code', 'code-line');

  if (text !== undefined && change) {
    const [start, end] = change;
    const finish = text.length - end;
    code.append(text.slice(0, start),
      element('span', 'changed-text', text.slice(start, finish)), text.slice(finish));
  } else {
    code.textContent = text ?? '';
  }
  cell.append(code);
  return cell;
}

function appendInlineRow(container, line, change, target) {
  container.append(diffCell(line.kind, [line.left, line.right], line.text, change, target));
}

function noteTarget(file, line) {
  const target = {
    path: file.path, fingerprint: file.fingerprint,
    side: line.kind === 'removed' ? 'old' : 'new', line: line.right ?? line.left
  };
  if (line.kind === 'context') target.baseLine = line.left;
  return target;
}

function appendContextRow(container, file, line) {
  const target = noteTarget(file, line);
  if (layout === 'inline') {
    appendInlineRow(container, line, undefined, target);
  } else {
    const row = element('div', 'diff-row');
    row.append(
      diffCell('context', [line.left], line.text),
      diffCell('context', [line.right], line.text, undefined, target)
    );
    container.append(row);
  }
}

function appendHunk(container, hunk, file) {
  container.append(element('div', 'hunk-header', hunk.label));
  for (const { context, removed, added, notes } of hunkBlocks(hunk.rows)) {
    if (context) {
      appendContextRow(container, file, context);
      continue;
    }

    const changes = removed.slice(0, added.length).map((before, index) => inlineChanges(before.text, added[index].text));
    if (layout === 'inline') {
      removed.forEach((before, index) => {
        const target = added[index] ? undefined : noteTarget(file, before);
        appendInlineRow(container, before, changes[index], target);
      });
      added.forEach((after, index) => appendInlineRow(container, after, changes[index], noteTarget(file, after)));
    } else {
      for (let pair = 0; pair < Math.max(removed.length, added.length); pair++) {
        const before = removed[pair];
        const after = added[pair];
        const row = element('div', 'diff-row');
        const oldTarget = before && !after ? noteTarget(file, before) : undefined;
        const newTarget = after ? noteTarget(file, after) : undefined;
        row.append(
          diffCell(before ? 'removed' : 'gap', [before?.left], before?.text, changes[pair], oldTarget),
          diffCell(after ? 'added' : 'gap', [after?.right], after?.text, changes[pair], newTarget)
        );
        container.append(row);
      }
    }
    for (const note of notes) container.append(element('div', 'diff-note', note));
  }
}

function appendContextRange(container, file, lines, start, end, right) {
  for (let left = start; left < end; left++) {
    const text = lines[left - 1].replace(/\r$/, '');
    appendContextRow(container, file, { kind: 'context', left, right: right++, text });
  }
}

function appendFullFile(container, file, hunks, lines) {
  let left = 1;
  let right = 1;
  for (const hunk of hunks) {
    appendContextRange(container, file, lines, left, hunk.oldStart, right);
    appendHunk(container, hunk, file);
    left = hunk.oldEnd;
    right = hunk.newEnd;
  }
  appendContextRange(container, file, lines, left, lines.length + 1, right);
}

const observer = new IntersectionObserver(records => {
  for (const record of records) {
    if (record.isIntersecting) populateSection(record.target);
  }
}, { root: diff, rootMargin: '350px 0px' });

function populateSection(section) {
  if (section.querySelector('.diff-body')) return;
  observer.unobserve(section);
  const file = fileBySection.get(section);
  const body = element('div', 'diff-body');
  body.classList.toggle('inline-diff', layout === 'inline');
  const hunks = parseHunks(file.hunks);
  const full = file.baseBlob && expandedFiles.has(file.path);
  const context = full ? fileContexts.get(file.baseBlob) : undefined;
  if (context?.lines) {
    appendFullFile(body, file, hunks, context.lines);
  } else {
    if (full) {
      if (!context) {
        fileContexts.set(file.baseBlob, {});
        vscode.postMessage({ type: 'file-context', path: file.path, blob: file.baseBlob });
      }
      body.append(element('p', 'diff-note', context?.error || 'Loading unchanged lines…'));
    }
    if (file.note) body.append(element('p', 'diff-note', file.note));
    else for (const hunk of hunks) appendHunk(body, hunk, file);
  }
  section.append(body);
}

function fullFileButton(section, file) {
  const button = element('button', 'file-header-button');
  button.type = 'button';
  function updateLabel() {
    const full = expandedFiles.has(file.path);
    button.textContent = full ? 'Show diff' : 'Show full file';
    button.setAttribute('aria-expanded', String(full));
  }
  button.addEventListener('click', event => {
    event.preventDefault();
    if (expandedFiles.has(file.path)) expandedFiles.delete(file.path);
    else expandedFiles.add(file.path);
    updateLabel();
    saveState();
    section.querySelector('.diff-body')?.remove();
    section.open = true;
    populateSection(section);
  });
  updateLabel();
  return button;
}

function openFileButton(file) {
  const button = element('button', 'file-header-button', '↗');
  button.type = 'button';
  button.title = 'Open in Editor';
  button.setAttribute('aria-label', `Open ${file.path} in editor`);
  button.addEventListener('click', event => {
    event.preventDefault();
    vscode.postMessage({ type: 'file-open', path: file.path });
  });
  return button;
}

function createSection(file, expanded = true) {
  const section = element('details', 'diff-file');
  section.open = expanded;
  const header = element('summary', 'file-header');
  const title = element('span', 'file-path',
    file.previousPath ? `${file.previousPath} → ${file.path}` : file.path);
  title.title = title.textContent;
  header.append(checkbox(file.path, `diff-check:${file.path}`, [file]), title);
  if (file.baseBlob) header.append(fullFileButton(section, file));
  header.append(openFileButton(file), statusLabel(file));
  section.append(header);
  fileBySection.set(section, file);
  if (expanded) observer.observe(section);
  section.addEventListener('toggle', () => {
    if (section.open) populateSection(section);
  });
  return section;
}

function renderDiff() {
  const visible = files.filter(file => !checked.has(file.path));
  const visiblePaths = new Set(visible.map(file => file.path));

  for (const [file, section] of sections) {
    if (visiblePaths.has(file)) continue;
    observer.unobserve(section);
    section.remove();
    sections.delete(file);
  }

  diffStatus.hidden = visible.length > 0 && !failure;
  swapBranches.hidden = !branches?.canSwap || !loaded || Boolean(failure) || files.length > 0;
  if (!diffStatus.hidden) {
    let text;
    if (failure) text = `Could not refresh the Git diff. ${failure}`;
    else if (!loaded) text = 'Loading Git changes…';
    else if (files.length) text = 'All changed files reviewed.';
    else if (branches) text = `“${branches.head}” has no file changes since its common ancestor with “${branches.base}”.`;
    else text = 'No Git changes to review.';
    if (diffStatusText.textContent !== text) diffStatusText.textContent = text;
  }

  let previous = diffStatus;
  for (const file of visible) {
    let section = sections.get(file.path);
    if (!section || fileBySection.get(section).fingerprint !== file.fingerprint) {
      const old = section;
      section = createSection(file, old?.open);
      sections.set(file.path, section);
      if (old) {
        observer.unobserve(old);
        old.replaceWith(section);
      }
    }
    const next = previous.nextElementSibling;
    if (next !== section) diff.insertBefore(section, next);
    previous = section;
  }
}

function render() {
  progress.textContent = files.length ? `${checked.size} of ${files.length} reviewed` : '';
  renderTree();
  renderDiff();
}

function renderStats() {
  if (!loaded) return;
  const totals = { added: 0, edited: 0, deleted: 0 };
  let partial = false;
  for (const file of files) {
    if (file.lineChanges) {
      totals.added += file.lineChanges.added;
      totals.edited += file.lineChanges.edited;
      totals.deleted += file.lineChanges.deleted;
    } else {
      partial = true;
    }
  }
  changeStats.replaceChildren(
    element('span', 'file-total', `${numberFormat.format(files.length)} ${files.length === 1 ? 'file' : 'files'} changed`),
    element('span', 'total-added', `${numberFormat.format(totals.added)} added`),
    element('span', 'total-edited', `${numberFormat.format(totals.edited)} edited`),
    element('span', 'total-deleted', `${numberFormat.format(totals.deleted)} deleted`)
  );
  changeStats.querySelector('.total-edited').title = 'Added and deleted lines paired within a contiguous change';
  if (partial) {
    const note = element('span', 'stats-note', 'Partial line totals');
    note.title = 'Line totals exclude oversized diffs that could not be counted';
    changeStats.append(note);
  }
}

function updateLayoutButtons() {
  for (const button of layoutButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.layout === layout));
  }
}

function changeLayout(mode) {
  if (layout === mode) return;
  const top = diff.getBoundingClientRect().top;
  const anchor = [...diff.querySelectorAll('.diff-file')].find(section => section.getBoundingClientRect().bottom > top);
  const offset = anchor?.getBoundingClientRect().top;
  layout = mode;
  updateLayoutButtons();
  saveState();
  for (const section of sections.values()) {
    const body = section.querySelector('.diff-body');
    if (!body) continue;
    body.remove();
    if (section.open) populateSection(section);
  }
  if (anchor) diff.scrollTop += anchor.getBoundingClientRect().top - offset;
}

updateLayoutButtons();
selectSidebar(sidebar);
renderNotes([]);
renderGit();
for (const button of layoutButtons) {
  button.addEventListener('click', () => changeLayout(button.dataset.layout));
}
for (const button of sidebarButtons) {
  button.addEventListener('click', () => {
    selectSidebar(button.dataset.sidebar);
    saveState();
  });
}
for (const button of gitActionButtons) {
  button.addEventListener('click', () => {
    const request = { action: button.dataset.gitAction, branch: gitState.branch, push: gitState.push };
    if (request.action === 'stage') submitGit(request);
    else if (request.action === 'push-only') submitGit({ ...request, head: gitState.head });
    else {
      gitDraft = request;
      renderGit();
      gitMessage.focus();
    }
  });
}
gitMessage.addEventListener('input', renderGit);
gitForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!gitSubmit.disabled) submitGit({ ...gitDraft, message: gitMessage.value });
});
gitForm.addEventListener('keydown', submitWithShortcut);
gitCancel.addEventListener('click', closeGitForm);
copyNotes.addEventListener('click', () => vscode.postMessage({ type: 'notes-copy' }));
clearNotes.addEventListener('click', () => vscode.postMessage({ type: 'notes-clear', revision }));
noteEditor.addEventListener('submit', event => {
  event.preventDefault();
  const comment = noteText.value.trim();
  if (draft && comment) vscode.postMessage({ type: 'note-save', ...draft, comment });
});
noteEditor.addEventListener('keydown', submitWithShortcut);
document.querySelector('#cancel-note').addEventListener('click', closeEditor);
deleteNote.addEventListener('click', () => {
  if (draft?.id) vscode.postMessage({ type: 'note-delete', id: draft.id, revision: draft.revision });
});
document.querySelector('#review-mode').addEventListener('click', () => vscode.postMessage({ type: 'review-mode' }));
swapBranches.addEventListener('click', () => vscode.postMessage({ type: 'swap-branches' }));
refreshButton.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
window.addEventListener('message', ({ data }) => {
  if (data.type === 'snapshot') {
    gitRepo = data.repo;
    renderGit();
    branches = data.branches;
    comparisonLabel.textContent = branches ? `${branches.base} → ${branches.head}` : 'HEAD → Working Tree';
    comparisonLabel.title = branches ? `Review changes on ${branches.head} since its common ancestor with ${branches.base}` :
      comparisonLabel.textContent;
    files = data.files;
    failure = data.failure;
    loaded = data.loaded;
    revision = data.revision;
    renderNotes(data.notes);
    renderStats();
  } else if (data.type === 'fetching') {
    refreshButton.disabled = data.active;
    refreshButton.textContent = data.active ? '…' : '↻';
    return;
  } else if (data.type === 'notes') {
    if (data.closeEditor) closeEditor();
    renderNotes(data.notes);
    notesFeedback.textContent = data.status;
    return;
  } else if (data.type === 'git-state') {
    gitState = data.state;
    gitBusy = data.busy;
    gitError = data.error || '';
    gitFeedback.textContent = data.status;
    renderGit();
    return;
  } else if (data.type === 'git-progress') {
    gitBusy = true;
    gitFeedback.textContent = data.status;
    renderGit();
    return;
  } else if (data.type === 'git-feedback') {
    gitFeedback.textContent = data.status;
    return;
  } else if (data.type === 'git-result') {
    gitPending = false;
    gitBusy = data.busy === true;
    gitFeedback.textContent = data.status;
    if (data.committed) closeGitForm();
    else renderGit();
    return;
  } else if (data.type === 'file-context') {
    fileContexts.set(data.blob, { lines: data.lines, error: data.error });
    for (const section of sections.values()) {
      const file = fileBySection.get(section);
      if (!section.open || data.blob !== file.baseBlob || !expandedFiles.has(file.path)) continue;
      const body = section.querySelector('.diff-body');
      if (!body) continue;
      body.remove();
      populateSection(section);
    }
    return;
  } else if (data.type !== 'checks') {
    return;
  }
  checked = new Set(data.checked);
  render();
});
vscode.postMessage({ type: 'ready' });
