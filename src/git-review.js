const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const maxPreviewBytes = 2 * 1024 * 1024;
const diffOptions = [
  '--no-ext-diff', '--no-textconv', '--no-color', '--full-index',
  '--unified=3', '--diff-algorithm=myers'
];

async function git(executable, cwd, args, { bytes = false, allowedExit = [], missing = false, input, env } = {}) {
  try {
    const pending = run(executable, args, {
      cwd,
      encoding: bytes ? 'buffer' : 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...env }
    });
    // Git can exit before consuming stdin, for example when it cannot lock the index.
    pending.child.stdin.on('error', () => {});
    pending.child.stdin.end(input);
    const { stdout } = await pending;
    return stdout;
  } catch (error) {
    if (allowedExit.includes(error.code)) return missing ? undefined : error.stdout;
    throw error;
  }
}

async function repositoryRoot(executable, folder) {
  const output = await git(executable, folder, ['rev-parse', '--show-toplevel']);
  return path.normalize(output.replace(/\r?\n$/, ''));
}

function relativePath(root, file) {
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return undefined;
  }
  return relative.split(path.sep).join('/');
}

function repositoryPath(root, file, locations) {
  // VS Code can open a folder by its symlink while Git reports the real path.
  for (const { local, canonical } of locations) {
    if (local === canonical) continue;
    const fromWorkspace = relativePath(local, file);
    if (fromWorkspace) return relativePath(root, path.join(canonical, fromWorkspace));
  }
  return relativePath(root, file);
}

function parseTracked(output) {
  if (!output) return [];
  const boundary = output.indexOf('\0\0');
  if (boundary < 0) throw new Error('Git returned an incomplete diff.');
  const metadata = output.slice(0, boundary).split('\0');
  const patches = output.slice(boundary + 2).split(/(?=^diff --git )/m);
  const files = [];
  let patchIndex = 0;
  for (let cursor = 0; cursor < metadata.length;) {
    const [oldMode, newMode, oldId, , rawStatus] = metadata[cursor++].slice(1).split(' ');
    const status = rawStatus[0];
    const sourcePath = metadata[cursor++];
    const renamed = status === 'R' || status === 'C';
    const filePath = renamed ? metadata[cursor++] : sourcePath;
    const patch = patches[patchIndex++] || '';
    const replacement = status === 'T' ? patches[patchIndex++] || '' : '';
    const index = /^index ([a-f\d]+)\.\.([a-f\d]+)(?: |$)/m.exec(patch);
    const replacementIndex = /^index ([a-f\d]+)\.\.([a-f\d]+)(?: |$)/m.exec(replacement);
    files.push({
      path: filePath,
      previousPath: renamed ? sourcePath : undefined,
      status,
      oldMode,
      newMode,
      oldId: index?.[1] || oldId,
      newId: replacementIndex?.[2] || index?.[2] || oldId,
      patch: patch + replacement
    });
  }
  return files;
}

function trackedPatch(executable, root, ...commits) {
  return git(executable, root, ['-c', 'diff.relative=false', 'diff', ...diffOptions,
    '--find-renames', '--ignore-submodules=none', '--abbrev=64', '--raw', '-z', '--patch', ...commits, '--']);
}

function summarizeFiles(entries) {
  return [...entries].map(summarize).sort((a, b) => a.path.localeCompare(b.path));
}

function blobId(content, algorithm) {
  return createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest('hex');
}

function countLineChanges(patch) {
  const totals = { added: 0, edited: 0, deleted: 0 };
  let inHunk = false;
  let added = 0;
  let removed = 0;

  function finishBlock() {
    const edited = Math.min(added, removed);
    totals.added += added - edited;
    totals.edited += edited;
    totals.deleted += removed - edited;
    added = 0;
    removed = 0;
  }

  for (const line of patch.split('\n')) {
    if (inHunk && line.startsWith('+')) {
      added++;
    } else if (inHunk && line.startsWith('-')) {
      removed++;
    } else if (!line.startsWith('\\')) {
      finishBlock();
      inHunk = line.startsWith('@@ ') || (inHunk && line.startsWith(' '));
    }
  }
  finishBlock();
  return totals;
}

function summarize(file) {
  const { path, previousPath, status, oldMode, newMode, oldId, newId, patch } = file;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([path, previousPath, status, oldMode, newMode, oldId, newId,
      oldMode === '160000' || newMode === '160000' ? patch : undefined]))
    .digest('hex');
  const firstHunk = patch?.search(/^@@ /m) ?? -1;
  const binary = /^Binary files |^GIT binary patch$/m.test(patch || '');
  const tooLarge = patch === null || patch.length > maxPreviewBytes;
  return {
    path,
    previousPath,
    status,
    fingerprint,
    lineChanges: file.lineChanges ?? (patch === null ? null : countLineChanges(patch)),
    hunks: firstHunk >= 0 && !tooLarge ? patch.slice(firstHunk) : '',
    baseBlob: !tooLarge && !binary && oldMode.startsWith('100') && newMode.startsWith('100') ? oldId : undefined,
    note: tooLarge ? 'This diff is too large to display.' :
      binary ? 'Binary file changed.' : !patch || firstHunk < 0 ? 'No text changes.' : undefined
  };
}

function isBinary(content) {
  return content.subarray(0, 8000).includes(0);
}

async function baseFileLines(executable, root, blob) {
  const size = Number(await git(executable, root, ['cat-file', '-s', blob]));
  if (size > maxPreviewBytes) throw new Error('This file is too large to show in full.');
  const content = await git(executable, root, ['cat-file', 'blob', blob], { bytes: true });
  if (isBinary(content)) throw new Error('This file has no text to display.');
  if (!content.length) return [];
  const lines = content.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function addedFileDiff(content) {
  if (isBinary(content)) return { patch: 'Binary files differ' };
  if (!content.length) return { patch: '' };
  if (content.length > maxPreviewBytes) {
    let lines = content.at(-1) === 10 ? 0 : 1;
    for (const byte of content) {
      if (byte === 10) lines++;
    }
    return { patch: null, lineChanges: { added: lines, edited: 0, deleted: 0 } };
  }
  const text = content.toString('utf8');
  const lines = text.split('\n');
  const endsWithNewline = lines.at(-1) === '';
  if (endsWithNewline) lines.pop();
  return {
    patch: `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => '+' + line).join('\n')}\n` +
      (endsWithNewline ? '' : '\\ No newline at end of file\n'),
    lineChanges: { added: lines.length, edited: 0, deleted: 0 }
  };
}

async function readUntracked(root, file) {
  const filename = path.join(root, file);
  try {
    const stat = await fs.lstat(filename);
    if (stat.isSymbolicLink()) {
      return { mode: '120000', content: await fs.readlink(filename, { encoding: 'buffer' }) };
    }
    if (stat.isFile()) {
      return { mode: stat.mode & 0o111 ? '100755' : '100644', content: await fs.readFile(filename) };
    }
    // Git reports a nested repository as an untracked directory.
    if (stat.isDirectory()) return undefined;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

async function diffBuffers(executable, original, modified) {
  if (original.length > maxPreviewBytes || modified.length > maxPreviewBytes) {
    return null;
  }
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'kalia-review-'));
  try {
    await Promise.all([
      fs.writeFile(path.join(folder, 'original'), original),
      fs.writeFile(path.join(folder, 'modified'), modified)
    ]);
    return await git(executable, folder, [
      'diff', '--no-index', ...diffOptions, '--', 'original', 'modified'
    ], { allowedExit: [1] });
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

async function snapshot(executable, root, buffers = new Map()) {
  const head = await git(executable, root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowedExit: [1] });
  const base = head.trim() || (await git(executable, root, ['hash-object', '-t', 'tree', '--stdin'])).trim();
  const algorithm = base.length === 64 ? 'sha256' : 'sha1';
  const zeroId = '0'.repeat(base.length);
  const [tracked, untracked, known] = await Promise.all([
    trackedPatch(executable, root, base),
    git(executable, root, ['ls-files', '--others', '--exclude-standard', '-z', '--']),
    buffers.size ? git(executable, root, ['ls-files', '--stage', '-z', '--']) : ''
  ]);

  const entries = new Map(parseTracked(tracked).map(file => [file.path, file]));
  const newPaths = new Set(untracked.split('\0').filter(Boolean));
  const knownModes = new Map(known.split('\0').filter(Boolean).map(record => {
    const tab = record.indexOf('\t');
    return [record.slice(tab + 1), record.slice(0, 6)];
  }));
  const overlayPaths = new Set([...newPaths, ...buffers.keys()]);
  for (const file of overlayPaths) {
    const entry = entries.get(file);
    if (entry?.newMode === '120000' || entry?.newMode === '160000') continue;
    const onDisk = newPaths.has(file) ? await readUntracked(root, file) : undefined;
    const knownMode = knownModes.get(file);
    if (!entry && !onDisk && (!knownMode || knownMode === '120000' || knownMode === '160000')) continue;

    const dirty = buffers.get(file);
    if (dirty === undefined && !onDisk) continue;
    const content = dirty !== undefined && onDisk?.mode !== '120000' ? Buffer.from(dirty) : onDisk.content;
    const oldMode = entry?.oldMode || (onDisk ? '000000' : knownMode);
    const newMode = onDisk?.mode || (entry?.newMode !== '000000' && entry?.newMode) || oldMode;
    const original = oldMode === '000000' ? undefined :
      await git(executable, root, ['cat-file', 'blob', `${base}:${entry?.previousPath || file}`],
        { bytes: true, allowedExit: [128], missing: true });
    const newId = blobId(content, algorithm);
    const oldId = original === undefined ? zeroId : blobId(original, algorithm);
    const status = entry?.previousPath ? entry.status :
      original === undefined ? 'A' : oldMode.slice(0, 3) === newMode.slice(0, 3) ? 'M' : 'T';
    if (status === 'M' && oldId === newId && oldMode === newMode) {
      entries.delete(file);
      continue;
    }
    entries.set(file, {
      path: file,
      previousPath: entry?.previousPath,
      status,
      oldMode: original === undefined ? '000000' : oldMode,
      newMode,
      oldId,
      newId,
      ...(original === undefined ? addedFileDiff(content) :
        { patch: await diffBuffers(executable, original, content) })
    });
  }

  const files = summarizeFiles(entries.values());
  return { revision: base, files };
}

async function resolveCommit(executable, root, ref) {
  if (!ref || ref.startsWith('-')) throw new Error('Enter a Git ref or commit.');
  const commit = (await git(executable, root,
    ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowedExit: [1] })).trim();
  if (!commit) throw new Error(`Git couldn’t find a commit for “${ref}”.`);
  return commit;
}

async function branchSnapshot(executable, root, comparison, previousRevision) {
  const [baseTip, head] = await Promise.all([
    resolveCommit(executable, root, comparison.base.ref),
    resolveCommit(executable, root, comparison.head.ref)
  ]);
  const base = (await git(executable, root, ['merge-base', baseTip, head], { allowedExit: [1] })).trim();
  if (!base) throw new Error('These refs have no common ancestor in the local repository.');
  const revision = `${base}:${head}`;
  if (revision === previousRevision) return { revision };
  const patch = await trackedPatch(executable, root, base, head);
  return { revision, files: summarizeFiles(parseTracked(patch)) };
}

module.exports = {
  baseFileLines, branchSnapshot, git, relativePath, repositoryPath, repositoryRoot, resolveCommit, snapshot
};
