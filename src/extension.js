const path = require('node:path');
const { realpath } = require('node:fs/promises');
const vscode = require('vscode');
const { registerThemeToggle } = require('./browser');
const { baseFileLines, relativePath, repositoryPath, repositoryRoot, snapshot } = require('./git-review');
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
    return { name: folder.name, local, canonical };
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
          <span class="revision">HEAD → Working Tree</span>
          <div class="layout-options" role="group" aria-label="Diff layout">
            <button type="button" data-layout="split" aria-pressed="true" title="Show before and after side by side">Split</button>
            <button type="button" data-layout="inline" aria-pressed="false" title="Show changes in a single column">Inline</button>
          </div>
        </div>
      </header>
      <div id="diff" class="diff-scroll" tabindex="0" aria-label="Unreviewed diffs">
        <p class="empty">Loading Git changes…</p>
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
        <div id="progress" class="progress" role="status"></div>
        <div id="tree" class="tree-scroll"></div>
      </div>
      <section id="notes-view" class="sidebar-view" aria-label="Review notes" hidden>
        <div class="notes-toolbar">
          <button id="copy-notes" class="text-button" type="button" disabled>Copy All</button>
          <span id="notes-feedback" role="status"></span>
        </div>
        <form id="note-editor" class="note-editor" hidden>
          <label id="note-location" for="note-text"></label>
          <textarea id="note-text" rows="4" maxlength="4000" required placeholder="Write a note for this line"></textarea>
          <div class="note-actions">
            <button type="submit" class="text-button primary-button" aria-keyshortcuts="Meta+S Control+S" title="Save note (Cmd+S or Ctrl+S)">Save Note</button>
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

function openReviewer(context, project, onClose) {
  const { executable, root, label, locations, repository } = project;
  const media = vscode.Uri.joinPath(context.extensionUri, 'reviewer');
  const panel = vscode.window.createWebviewPanel(
    'kalia.codeReviewer', `Code Reviewer · ${label}`, vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [media] }
  );
  const review = new ReviewState();
  const notesKey = `kalia.reviewNotes:${root}`;
  const notes = new ReviewNotes(context.globalState.get(notesKey));
  const originalFiles = new Map();
  const watchers = [];
  let ready = false;
  let disposed = false;
  let loaded = false;
  let failure = '';
  let timer;
  let refreshTask;
  let pending = false;
  let lastRefresh = 0;

  function sendSnapshot() {
    if (ready && !disposed) {
      void panel.webview.postMessage({
        type: 'snapshot', files: [...review.files.values()], checked: review.getChecks(), failure, loaded,
        revision: notes.revision, notes: loaded ? notes.list() : []
      });
    }
  }

  function sendNotes(status, closeEditor = false) {
    if (ready && !disposed) {
      void panel.webview.postMessage({ type: 'notes', notes: notes.list(), status, closeEditor });
    }
  }

  function persistNotes() {
    void context.globalState.update(notesKey, notes.savedState()).then(undefined, error => {
      sendNotes(`Could not store review notes. ${error.message}`);
    });
  }

  async function updateSnapshot() {
    try {
      const buffers = new Map();
      for (const document of vscode.workspace.textDocuments) {
        if (!document.isDirty || !supportedSchemes.has(document.uri.scheme)) continue;
        const file = repositoryPath(root, document.uri.fsPath, locations);
        if (file) buffers.set(file, document.getText());
      }
      const { revision, files } = await snapshot(executable, root, buffers);
      if (disposed) return;
      const changed = review.update(files);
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
      if (failure !== message) {
        failure = message;
        sendSnapshot();
      }
    }
  }

  function refresh() {
    if (disposed || refreshTask) return refreshTask;
    clearTimeout(timer);
    pending = false;
    refreshTask = updateSnapshot().finally(() => {
      refreshTask = undefined;
      lastRefresh = Date.now();
      if (pending && !disposed) scheduleRefresh();
    });
    return refreshTask;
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
        scheduleRefresh(0);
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
      } else if (message?.type === 'notes-copy') {
        void copyNotes();
      } else if (message?.type === 'file-context' && loaded) {
        void sendFullFile(message);
      }
    }),
    panel.onDidChangeViewState(event => {
      if (event.webviewPanel.visible) {
        sendSnapshot();
        scheduleRefresh(0);
      }
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.contentChanges.length) onDocument(event.document.uri);
    }),
    vscode.workspace.onDidSaveTextDocument(document => onDocument(document.uri)),
    vscode.workspace.onDidCloseTextDocument(document => onDocument(document.uri))
  );

  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '**/*'));
  watchers.push(watcher, watcher.onDidChange(onDocument), watcher.onDidCreate(onDocument), watcher.onDidDelete(onDocument));
  if (repository) watchers.push(repository.state.onDidChange(() => scheduleRefresh()));
  // Workspace watcher exclusions can hide Git metadata or external writes.
  const poll = setInterval(() => {
    if (panel.visible && !refreshTask && !pending && Date.now() - lastRefresh > 2500) scheduleRefresh(0);
  }, 1000);

  panel.onDidDispose(() => {
    disposed = true;
    clearTimeout(timer);
    clearInterval(poll);
    for (const watcher of watchers) watcher.dispose();
    onClose();
  });
  panel.webview.html = webviewHtml(panel.webview, media);
  return panel;
}

function activate(context) {
  registerThemeToggle(context);
  const panels = new Map();
  context.subscriptions.push(
    new vscode.Disposable(() => {
      for (const panel of panels.values()) panel.dispose();
    }),
    vscode.commands.registerCommand('kalia.openCodeReviewer', async () => {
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
          placeHolder: 'Choose a Git project to review',
          matchOnDescription: true
        });
        if (!project) return;

        const existing = panels.get(project.root);
        if (existing) {
          existing.reveal();
        } else {
          const panel = openReviewer(context, project, () => panels.delete(project.root));
          panels.set(project.root, panel);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not open the Code Reviewer. ${error.message}`);
      }
    })
  );
}

module.exports = { activate };
