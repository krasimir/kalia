const path = require('node:path');
const { realpath } = require('node:fs/promises');
const vscode = require('vscode');
const { registerThemeToggle } = require('./browser');
const { baseFileLines, branchSnapshot, relativePath, repositoryPath, repositoryRoot, snapshot } = require('./git-review');
const { comparisonEndpoint, fetchPullRequestRefs, listRefs } = require('./git-refs');
const { gitReviewerState, runGitAction } = require('./git-actions');
const { ReviewState } = require('./review-state');
const { ReviewNotes } = require('./review-notes');

const supportedSchemes = new Set(['file', 'vscode-remote']);

async function getProjects() {
  const builtIn = vscode.extensions.getExtension('vscode.git');
  const gitExtension = await builtIn?.activate().catch(() => undefined);
  const api = gitExtension?.enabled ? gitExtension.getAPI(1) : undefined;
  const executable = api?.git.path || 'git';
  const workspaceFolders = (vscode.workspace.workspaceFolders || [])
    .filter(folder => supportedSchemes.has(folder.uri.scheme));
  const locations = await Promise.all(workspaceFolders.map(async folder => {
    const local = folder.uri.fsPath;
    const canonical = await realpath(local).catch(() => local);
    return { name: folder.name, local, canonical, uri: folder.uri };
  }));
  locations.sort((a, b) => b.local.length - a.local.length);
  const projects = new Map();

  await Promise.all(locations.map(async folder => {
    try {
      const root = await repositoryRoot(executable, folder.canonical);
      if (!projects.has(root)) {
        const label = relativePath(root, folder.canonical) ? path.basename(root) : folder.name;
        projects.set(root, { label, description: root, root, executable, locations });
      }
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Git is required to open the Code Reviewer.');
      if (!/not a git repository/i.test(error.stderr || '')) throw error;
    }
  }));
  for (const repository of api?.repositories || []) {
    const local = path.normalize(repository.rootUri.fsPath);
    const root = await realpath(local).catch(() => local);
    if (projects.has(root)) {
      projects.get(root).repository = repository;
    } else if (locations.some(folder => relativePath(folder.canonical, root))) {
      projects.set(root, { label: path.basename(root), description: root, root, executable, locations, repository });
    }
  }

  return [...projects.values()].sort((a, b) => a.label.localeCompare(b.label));
}

async function pickBranches(project) {
  const { executable, root } = project;
  const custom = { label: 'Enter a ref, commit, or review link…' };
  const refs = [custom, ...await listRefs(executable, root)];
  async function pickSide(placeHolder) {
    const option = await vscode.window.showQuickPick(refs, {
      placeHolder, matchOnDescription: true
    });
    if (!option || option.ref) return option;
    const value = await vscode.window.showInputBox({
      prompt: placeHolder,
      placeHolder: 'origin/main, a commit SHA, #123, or a GitHub review URL',
      validateInput: input => input.trim() ? undefined : 'Enter a Git ref, commit, or review link.'
    });
    if (value) return comparisonEndpoint(executable, root, value.trim());
  }

  const base = await pickSide('Choose the base branch to compare against');
  if (!base) return undefined;
  const head = await pickSide('Choose the branch whose changes you want to review');
  if (!head) return undefined;
  return { base, head };
}

function branchReviewKey(project, comparison) {
  // Keep the original key so saved notes survive the branch review rename.
  return JSON.stringify([project.root, 'pull-request', comparison.base.ref, comparison.head.ref]);
}

function webviewHtml(webview, media) {
  const stylesheet = webview.asWebviewUri(vscode.Uri.joinPath(media, 'reviewer.css'));
  const patch = webview.asWebviewUri(vscode.Uri.joinPath(media, 'patch.js'));
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'reviewer.js'));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${webview.cspSource}; style-src ${webview.cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Code Reviewer</title>
  <link rel="stylesheet" href="${stylesheet}">
  <script defer src="${patch}"></script>
  <script defer src="${script}"></script>
</head>
<body>
  <main class="review">
    <section class="pane diff-pane" aria-label="Git diff">
      <header class="pane-header diff-header">
        <div id="change-stats" class="change-stats" role="status" aria-label="Change summary"></div>
        <div class="diff-controls">
          <span id="comparison-label" class="revision">HEAD → Working Tree</span>
          <button id="review-mode" class="text-button" type="button" aria-label="Choose what to review">Review…</button>
          <div class="layout-options" role="group" aria-label="Diff layout">
            <button type="button" data-layout="split" aria-pressed="true" title="Show before and after side by side">Split</button>
            <button type="button" data-layout="inline" aria-pressed="false" title="Show changes in a single column">Inline</button>
          </div>
        </div>
      </header>
      <div id="diff" class="diff-scroll" tabindex="0" aria-label="Unreviewed diffs">
        <p id="diff-status" class="empty">
          <span id="diff-status-text" role="status">Loading Git changes…</span>
          <button id="swap-branches" class="text-button" type="button" hidden>Swap Branches</button>
        </p>
      </div>
    </section>
    <aside class="pane files-pane" aria-label="Review sidebar">
      <header class="pane-header">
        <div class="sidebar-options" role="group" aria-label="Review sidebar view">
          <button type="button" data-sidebar="files" aria-pressed="true" aria-controls="files-view">Changed Files</button>
          <button type="button" data-sidebar="notes" aria-pressed="false" aria-controls="notes-view">Notes (0)</button>
        </div>
        <button id="refresh" class="icon-button" type="button" aria-label="Refresh Git changes" title="Refresh Git changes">↻</button>
      </header>
      <div id="files-view" class="sidebar-view">
        <section id="git-view" class="git-bar" aria-label="Git actions">
          <div class="git-toolbar">
            <span id="git-branch" class="git-branch">Loading…</span>
            <span id="git-changes" class="git-changes" role="status"></span>
            <div id="git-actions" class="git-actions">
              <button id="git-push-only" type="button" class="git-icon" data-git-action="push-only" hidden disabled><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 11V3M4 7l4-4 4 4M3 14h10"/></svg><span id="git-push-count"></span></button>
              <button type="button" class="git-icon" data-git-action="stage" aria-label="Stage All Files" title="Stage All Files" disabled><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg></button>
              <button type="button" class="git-icon" data-git-action="commit" aria-label="Stage and Commit" title="Stage and Commit" disabled><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.5"/><path d="M1.5 8h4M10.5 8h4"/></svg></button>
              <button type="button" class="git-icon" data-git-action="push" aria-label="Stage, Commit and Push" title="Stage, Commit and Push" disabled><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3M4 7l4-4 4 4"/></svg></button>
            </div>
          </div>
          <form id="git-form" class="git-form" hidden>
            <label for="git-message">Commit message</label>
            <textarea id="git-message" rows="3" required></textarea>
            <p id="git-target" hidden></p>
            <div class="form-actions">
              <button id="git-submit" type="submit" class="text-button primary-button" aria-describedby="git-target" aria-keyshortcuts="Meta+S Control+S Shift+Enter" title="Submit (Cmd+S, Ctrl+S, or Shift+Enter)"></button>
              <button id="git-cancel" type="button" class="text-button">Cancel</button>
            </div>
          </form>
          <p id="git-availability" class="git-hint"></p>
          <p id="git-feedback" class="git-hint" role="status"></p>
        </section>
        <div id="progress" class="progress" role="status"></div>
        <div id="tree" class="tree-scroll"></div>
      </div>
      <section id="notes-view" class="sidebar-view" aria-label="Review notes" hidden>
        <div class="notes-toolbar">
          <button id="copy-notes" class="text-button" type="button" disabled>Copy All</button>
          <button id="clear-notes" class="text-button" type="button" aria-label="Clear all notes" disabled>Clear</button>
          <span id="notes-feedback" role="status"></span>
        </div>
        <form id="note-editor" class="note-editor" hidden>
          <label id="note-location" for="note-text"></label>
          <textarea id="note-text" rows="4" maxlength="4000" required placeholder="Write a note for this line"></textarea>
          <div class="form-actions">
            <button type="submit" class="text-button primary-button" aria-keyshortcuts="Meta+S Control+S Shift+Enter" title="Save note (Cmd+S, Ctrl+S, or Shift+Enter)">Save Note</button>
            <button id="cancel-note" type="button" class="text-button">Cancel</button>
            <button id="delete-note" type="button" class="text-button" hidden>Delete</button>
          </div>
        </form>
        <div id="notes-list" class="notes-scroll"></div>
      </section>
    </aside>
  </main>
</body>
</html>`;
}

function openReviewer(context, project, comparison, savedNotes, gitOperations, { onChooseReview, onSwapBranches, onClose }) {
  const { executable, root, label, locations, repository } = project;
  const media = vscode.Uri.joinPath(context.extensionUri, 'reviewer');
  const branches = comparison && {
    base: comparison.base.label,
    head: comparison.head.label,
    canSwap: comparison.base.ref !== comparison.head.ref
  };
  const title = branches ? `Branch Review · ${branches.base} → ${branches.head}` : `${label} - Code Reviewer`;
  const panel = vscode.window.createWebviewPanel(
    'kalia.codeReviewer', title, vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [media] }
  );
  const review = new ReviewState();
  const notesKey = comparison ? `kalia.comparisonNotes:${branchReviewKey(project, comparison)}` : `kalia.reviewNotes:${root}`;
  const notes = new ReviewNotes(savedNotes.has(notesKey) ? savedNotes.get(notesKey) : context.globalState.get(notesKey));
  const originalFiles = new Map();
  const watchers = [];
  let ready = false;
  let disposed = false;
  let loaded = false;
  let failure = '';
  let timer;
  let refreshTask;
  let remoteRefreshTask;
  let pending = false;
  let lastRefresh = 0;
  let gitVisible = false;
  let gitStateTask;
  let gitStatus = '';
  let gitStatusTimer;

  function updateTitle() {
    if (comparison || disposed) return;
    panel.title = review.files.size ? `* ${title}` : title;
  }

  function sendSnapshot() {
    updateTitle();
    if (ready && !disposed) {
      void panel.webview.postMessage({
        type: 'snapshot', files: [...review.files.values()], checked: review.getChecks(), failure, loaded,
        revision: notes.revision, notes: loaded ? notes.list() : [], branches, repo: label
      });
    }
  }

  function sendNotes(status, closeEditor = false) {
    if (ready && !disposed) {
      void panel.webview.postMessage({ type: 'notes', notes: notes.list(), status, closeEditor });
    }
  }

  function persistNotes() {
    const state = notes.savedState();
    // A reviewer can reopen while VS Code's storage cache still holds an older value.
    savedNotes.set(notesKey, state);
    void context.globalState.update(notesKey, state).then(undefined, error => {
      sendNotes(`Could not store review notes. ${error.message}`);
    });
  }

  function sendGit(type, data) {
    if (ready && !disposed) void panel.webview.postMessage({ type, ...data });
  }

  function refreshGitState() {
    if (!gitVisible || !ready || disposed || gitStateTask) return;
    gitStateTask = gitReviewerState(executable, root).then(state => {
      sendGit('git-state', { state, busy: gitOperations.has(root), status: gitStatus });
    }, error => {
      sendGit('git-state', { error: error.stderr?.trim() || error.message, busy: gitOperations.has(root), status: gitStatus });
    }).finally(() => { gitStateTask = undefined; });
  }

  async function handleGitAction(request) {
    if (gitOperations.has(root)) {
      sendGit('git-result', { status: 'A Git action is already running for this repository.', busy: true });
      return;
    }
    gitOperations.add(root);
    clearTimeout(gitStatusTimer);
    gitStatus = '';
    try {
      const result = await runGitAction(executable, root, request, status => {
        gitStatus = status;
        sendGit('git-progress', { status });
      });
      gitStatus = result.status;
      sendGit('git-result', result);
      if (result.transient && !disposed) {
        gitStatusTimer = setTimeout(() => {
          gitStatus = '';
          sendGit('git-feedback', { status: gitStatus });
        }, 4000);
      }
    } finally {
      gitOperations.delete(root);
      scheduleRefresh(0);
    }
  }

  async function updateSnapshot(fetchFromRemote) {
    try {
      let result;
      if (comparison) {
        if (fetchFromRemote) await fetchPullRequestRefs(executable, root, comparison);
        result = await branchSnapshot(executable, root, comparison, loaded ? notes.revision : undefined);
      } else {
        const buffers = new Map();
        for (const document of vscode.workspace.textDocuments) {
          if (!document.isDirty || !supportedSchemes.has(document.uri.scheme)) continue;
          const file = repositoryPath(root, document.uri.fsPath, locations);
          if (file) buffers.set(file, document.getText());
        }
        result = await snapshot(executable, root, buffers);
      }
      if (disposed) return;
      const { revision, files } = result;
      const changed = files !== undefined && review.update(files);
      const revisionChanged = revision !== notes.revision;
      const notesChanged = (!loaded || changed || revisionChanged) && notes.update(revision, review.files);
      if (notesChanged) persistNotes();
      if (!loaded || failure || changed || revisionChanged || notesChanged) {
        loaded = true;
        failure = '';
        sendSnapshot();
      }
    } catch (error) {
      const message = error.stderr?.trim() || error.message;
      if (fetchFromRemote && !disposed) void vscode.window.showErrorMessage(`Could not refresh the comparison. ${message}`);
      if (failure !== message) {
        failure = message;
        sendSnapshot();
      }
    }
  }

  function refresh(fetchFromRemote = false) {
    if (disposed || refreshTask) return refreshTask;
    clearTimeout(timer);
    pending = false;
    refreshGitState();
    refreshTask = updateSnapshot(fetchFromRemote).finally(() => {
      refreshTask = undefined;
      lastRefresh = Date.now();
      if (pending && !disposed) scheduleRefresh();
    });
    return refreshTask;
  }

  function refreshFromButton() {
    if (!comparison?.base.pullRequest && !comparison?.head.pullRequest) {
      scheduleRefresh(0);
      return;
    }
    if (remoteRefreshTask) return;
    void panel.webview.postMessage({ type: 'fetching', active: true });
    remoteRefreshTask = Promise.resolve(refreshTask).then(() => refresh(true)).finally(() => {
      remoteRefreshTask = undefined;
      if (!disposed) void panel.webview.postMessage({ type: 'fetching', active: false });
    });
  }

  async function copyNotes() {
    try {
      if (refreshTask) await refreshTask;
      await refresh();
      if (disposed) return;
      if (failure) {
        sendNotes('Could not refresh the notes for copying.');
        return;
      }
      const text = notes.format();
      if (!text) {
        sendNotes('No notes to copy.');
        return;
      }
      await vscode.env.clipboard.writeText(text);
      sendNotes('Notes copied.');
    } catch (error) {
      sendNotes(`Could not copy notes. ${error.message}`);
    }
  }

  async function sendFullFile({ path, blob }) {
    if (!blob || review.files.get(path)?.baseBlob !== blob) return;
    try {
      if (!originalFiles.has(blob)) originalFiles.set(blob, await baseFileLines(executable, root, blob));
      if (!disposed) void panel.webview.postMessage({ type: 'file-context', blob, lines: originalFiles.get(blob) });
    } catch (error) {
      if (!disposed) void panel.webview.postMessage({ type: 'file-context', blob, error: error.message });
    }
  }

  async function openFile(filePath) {
    const file = review.files.get(filePath);
    if (!file) return;
    const filename = path.resolve(root, file.path);
    if (relativePath(root, filename) !== file.path) return;

    const document = vscode.workspace.textDocuments.find(({ uri }) =>
      supportedSchemes.has(uri.scheme) && repositoryPath(root, uri.fsPath, locations) === file.path);
    let uri = document?.uri;
    if (!uri) {
      for (const folder of locations) {
        const relative = relativePath(folder.canonical, filename);
        if (!relative) continue;
        uri = vscode.Uri.joinPath(folder.uri, relative);
        break;
      }
    }
    uri ||= vscode.Uri.file(filename);

    try {
      if (!document?.isDirty) {
        const info = await vscode.workspace.fs.stat(uri);
        if (info.type & vscode.FileType.Directory) throw new Error('The path is a directory in the current checkout.');
      }
      await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: panel.viewColumn, preview: false });
    } catch (error) {
      const message = error.code === 'FileNotFound' ? 'The file is missing from the current checkout.' : error.message;
      void vscode.window.showErrorMessage(`Could not open ${file.path}. ${message}`);
    }
  }

  function scheduleRefresh(delay = 160) {
    if (disposed) return;
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), delay);
  }

  function onDocument(uri) {
    if (supportedSchemes.has(uri.scheme) && repositoryPath(root, uri.fsPath, locations)) scheduleRefresh();
  }

  watchers.push(
    panel.webview.onDidReceiveMessage(message => {
      if (message?.type === 'ready') {
        ready = true;
        sendSnapshot();
        scheduleRefresh(0);
      } else if (message?.type === 'refresh') {
        refreshFromButton();
      } else if (message?.type === 'review-mode') {
        void onChooseReview();
      } else if (message?.type === 'swap-branches' && branches?.canSwap) {
        onSwapBranches({ base: comparison.head, head: comparison.base });
      } else if (message?.type === 'git-view') {
        gitVisible = message.visible === true;
        refreshGitState();
      } else if (message?.type === 'git-action' && gitVisible) {
        void handleGitAction(message);
      } else if (message?.type === 'check' && Array.isArray(message.entries) &&
          typeof message.checked === 'boolean') {
        review.setChecked(message.entries, message.checked);
        void panel.webview.postMessage({ type: 'checks', checked: review.getChecks() });
      } else if (message?.type === 'note-save' && loaded) {
        const file = review.files.get(message.path);
        const baseLineCount = originalFiles.get(file?.baseBlob)?.length;
        if (notes.save(review.files, message, baseLineCount)) {
          persistNotes();
          sendNotes('Note saved.', true);
        } else {
          sendNotes('This line is no longer available. Open its current version to leave a note.');
        }
      } else if (message?.type === 'note-delete' && message.revision === notes.revision) {
        if (notes.delete(message.id)) {
          persistNotes();
          sendNotes('Note deleted.', true);
        }
      } else if (message?.type === 'notes-clear' && loaded && message.revision === notes.revision) {
        if (notes.clear()) {
          persistNotes();
          sendNotes('Notes cleared.');
        }
      } else if (message?.type === 'notes-copy') {
        void copyNotes();
      } else if (message?.type === 'file-open' && loaded) {
        void openFile(message.path);
      } else if (message?.type === 'file-context' && loaded) {
        void sendFullFile(message);
      }
    }),
    panel.onDidChangeViewState(event => {
      if (event.webviewPanel.visible) {
        sendSnapshot();
        scheduleRefresh(0);
      }
    })
  );

  if (!comparison) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '**/*'));
    watchers.push(
      watcher, watcher.onDidChange(onDocument), watcher.onDidCreate(onDocument), watcher.onDidDelete(onDocument),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.contentChanges.length) onDocument(event.document.uri);
      }),
      vscode.workspace.onDidSaveTextDocument(document => onDocument(document.uri)),
      vscode.workspace.onDidCloseTextDocument(document => onDocument(document.uri))
    );
  }
  if (repository) watchers.push(repository.state.onDidChange(() => scheduleRefresh()));
  // Workspace watcher exclusions can hide Git metadata or external writes.
  const poll = setInterval(() => {
    if (panel.visible && !refreshTask && !pending && Date.now() - lastRefresh > 2500) scheduleRefresh(0);
  }, 1000);

  panel.onDidDispose(() => {
    disposed = true;
    clearTimeout(timer);
    clearTimeout(gitStatusTimer);
    clearInterval(poll);
    for (const watcher of watchers) watcher.dispose();
    onClose();
  });
  panel.webview.html = webviewHtml(panel.webview, media);
  return { panel, refresh: () => scheduleRefresh(0) };
}

function activate(context) {
  registerThemeToggle(context);
  const panels = new Map();
  const savedNotes = new Map();
  const gitOperations = new Set();

  function showReviewer(project, comparison) {
    const key = comparison ? branchReviewKey(project, comparison) : project.root;
    const existing = panels.get(key);
    if (existing) {
      existing.panel.reveal();
      existing.refresh();
      return;
    }

    const reviewer = openReviewer(context, project, comparison, savedNotes, gitOperations, {
      onChooseReview: () => chooseReview(project),
      onSwapBranches: reversed => showReviewer(project, reversed),
      onClose: () => panels.delete(key)
    });
    panels.set(key, reviewer);
  }

  async function chooseReview(project) {
    const options = [
      { label: 'Review a Branch', description: 'Changes since it diverged from the base branch', branch: true },
      { label: 'Review Working Tree', branch: false }
    ];
    const selected = await vscode.window.showQuickPick(options, { placeHolder: 'Choose what to review' });
    if (!selected) return;
    if (selected.branch) await reviewBranch(project);
    else showReviewer(project);
  }

  async function reviewBranch(project) {
    try {
      const comparison = await pickBranches(project);
      if (!comparison) return;

      if (comparison.base.pullRequest || comparison.head.pullRequest) {
        await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification, title: 'Kalia is fetching branch refs'
        }, () => fetchPullRequestRefs(project.executable, project.root, comparison));
      }
      showReviewer(project, comparison);
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not open the branch review. ${error.stderr?.trim() || error.message}`);
    }
  }

  async function pickProject(review) {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage('Trust this workspace to use the Code Reviewer.');
      return;
    }

    try {
      const projects = await getProjects();
      if (!projects.length) {
        void vscode.window.showInformationMessage('Open a Git project in this workspace to review its changes.');
        return;
      }
      const project = await vscode.window.showQuickPick(projects, {
        placeHolder: 'Choose a Git project to review', matchOnDescription: true
      });
      if (!project) return;
      await review(project);
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not open the Code Reviewer. ${error.message}`);
    }
  }

  context.subscriptions.push(
    new vscode.Disposable(() => {
      for (const { panel } of panels.values()) panel.dispose();
    }),
    vscode.commands.registerCommand('kalia.openCodeReviewer', () => pickProject(showReviewer)),
    vscode.commands.registerCommand('kalia.reviewBranch', () => pickProject(reviewBranch))
  );
}

module.exports = { activate };
