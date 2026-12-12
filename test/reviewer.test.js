const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { baseFileLines, branchSnapshot, repositoryPath, snapshot } = require('../src/git-review');
const { comparisonEndpoint, fetchPullRequestRefs, listRefs } = require('../src/git-refs');
const { gitActionContext, gitReviewerState, runGitAction } = require('../src/git-actions');
const { ReviewState } = require('../src/review-state');
const { ReviewNotes } = require('../src/review-notes');

async function repository(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kalia-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Kalia');
  git('config', 'user.email', 'kalia@example.com');
  git('config', 'core.autocrlf', 'false');
  const write = async (name, content) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  };
  const readSnapshot = buffers => snapshot('git', root, buffers);
  return { root, git, write, readSnapshot, read: async buffers => (await readSnapshot(buffers)).files };
}

test('reads staged, unstaged, renamed, deleted, untracked and binary changes', async t => {
  const repo = await repository(t);
  await repo.write('rename me.txt', 'moved\n');
  await repo.write('gone.txt', 'removed\n');
  await repo.write('nested/work.txt', 'old\n');
  await repo.write('bin.dat', Buffer.from([0, 1]));
  await repo.write('.gitignore', 'ignore.txt\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  repo.git('mv', 'rename me.txt', 'renamed file.txt');
  await fs.unlink(path.join(repo.root, 'gone.txt'));
  await repo.write('nested/work.txt', 'staged\n');
  repo.git('add', 'nested/work.txt');
  await repo.write('nested/work.txt', 'working\n');
  await repo.write('bin.dat', Buffer.from([0, 2]));
  await repo.write('new.txt', 'untracked\n');
  await repo.write('ignore.txt', 'ignored\n');

  const files = new Map((await repo.read()).map(file => [file.path, file]));
  assert.equal(files.size, 5);
  assert.equal(files.get('gone.txt').status, 'D');
  assert.deepEqual(files.get('gone.txt').lineChanges, { added: 0, edited: 0, deleted: 1 });
  assert.equal(files.get('renamed file.txt').previousPath, 'rename me.txt');
  assert.match(files.get('nested/work.txt').hunks, /-old\n\+working/);
  assert.deepEqual(files.get('nested/work.txt').lineChanges, { added: 0, edited: 1, deleted: 0 });
  assert.match(files.get('new.txt').hunks, /\+untracked/);
  assert.deepEqual(files.get('new.txt').lineChanges, { added: 1, edited: 0, deleted: 0 });
  assert.equal(files.get('bin.dat').note, 'Binary file changed.');
  assert.deepEqual(files.get('bin.dat').lineChanges, { added: 0, edited: 0, deleted: 0 });

  await repo.write('bin.dat', Buffer.from([0, 3]));
  const updated = (await repo.read()).find(file => file.path === 'bin.dat');
  assert.notEqual(updated.fingerprint, files.get('bin.dat').fingerprint);
});

test('a bulk check gets invalidated only for changed files, including unsaved edits', async t => {
  const repo = await repository(t);
  await repo.write('folder/a.txt', 'base\n');
  await repo.write('folder/nested/b.txt', 'base\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  await repo.write('folder/a.txt', 'first\n');
  await repo.write('folder/nested/b.txt', 'first\n');

  const review = new ReviewState();
  const first = await repo.read();
  review.update(first);
  review.setChecked(first, true);
  assert.deepEqual(review.getChecks(), ['folder/a.txt', 'folder/nested/b.txt']);

  const dirty = await repo.read(new Map([['folder/a.txt', 'edited before save\n']]));
  assert.match(dirty[0].hunks, /\+edited before save/);
  assert.deepEqual(dirty[0].lineChanges, { added: 0, edited: 1, deleted: 0 });
  review.update(dirty);
  review.setChecked(first, true);
  assert.deepEqual(review.getChecks(), ['folder/nested/b.txt'], 'stale checkbox events cannot check newer edits');

  review.setChecked([dirty[0]], true);
  await repo.write('folder/a.txt', 'edited before save\n');
  assert.equal(review.update(await repo.read()), false, 'saving identical content preserves checks');
  assert.deepEqual(review.getChecks(), ['folder/nested/b.txt', 'folder/a.txt']);

  await repo.write('folder/a.txt', 'base\n');
  review.update(await repo.read());
  await repo.write('folder/a.txt', 'edited before save\n');
  review.update(await repo.read());
  assert.deepEqual(review.getChecks(), ['folder/nested/b.txt']);
});

test('reviews an unborn repository and an unsaved edit in a clean tracked file', async t => {
  const repo = await repository(t);
  await repo.write('staged.txt', 'staged\n');
  repo.git('add', 'staged.txt');
  await repo.write('untracked.txt', 'untracked\n');
  assert.deepEqual((await repo.read()).map(file => file.status), ['A', 'A']);

  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  const [dirty] = await repo.read(new Map([['staged.txt', 'edited\n']]));
  assert.equal(dirty.path, 'staged.txt');
  assert.equal(dirty.status, 'M');
  assert.match(dirty.hunks, /-staged\n\+edited/);
  await repo.write('staged.txt', 'edited\n');
  const [saved] = await repo.read();
  assert.equal(saved.fingerprint, dirty.fingerprint);
});

test('keeps neighboring patches attached to the right file across a type change', { skip: process.platform === 'win32' }, async t => {
  const repo = await repository(t);
  await repo.write('a.txt', 'original file\n');
  await repo.write('z.txt', 'original neighboring file\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');

  await fs.unlink(path.join(repo.root, 'a.txt'));
  await fs.symlink('z.txt', path.join(repo.root, 'a.txt'));
  await repo.write('z.txt', 'updated neighboring file\n');
  const [typeChange, neighbor] = await repo.read();
  assert.equal(typeChange.status, 'T');
  assert.match(typeChange.hunks, /\+z\.txt/);
  assert.match(neighbor.hunks, /\+updated neighboring file/);
});

test('matches editor buffers opened through a workspace folder alias', () => {
  const root = path.resolve('physical', 'project');
  const local = path.resolve('workspace', 'alias');
  const canonical = path.join(root, 'packages', 'app');
  const locations = [{ local, canonical }];
  assert.equal(repositoryPath(root, path.join(local, 'src', 'main.js'), locations), 'packages/app/src/main.js');
  assert.equal(repositoryPath(root, path.join(root, 'README.md'), locations), 'README.md');
  assert.equal(repositoryPath(root, path.resolve('workspace', 'other.js'), locations), undefined);
});

test('counts edits within a change block and counts separate additions and deletions independently', async t => {
  const repo = await repository(t);
  await repo.write('stats.txt', 'delete me\nalpha\nold version\nbeta\nend');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  await repo.write('stats.txt', 'alpha\nnew version\nnew in the same block\nbeta\nadded near end\nend');

  const [file] = await repo.read();
  assert.deepEqual(file.lineChanges, { added: 2, edited: 1, deleted: 1 });
});

test('notes follow their exact lines across other edits and remain available after reopening', async t => {
  const repo = await repository(t);
  const base = 'header one\nheader two\nheader three\nold target\nfooter\n';
  const changed = base.replace('old target', 'new target');
  await repo.write('src/a.txt', base);
  await repo.write('src/b.txt', 'before\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  await repo.write('src/a.txt', changed);
  await repo.write('src/b.txt', 'after\n');

  let notes = new ReviewNotes();
  const first = await repo.readSnapshot();
  const firstFiles = new Map(first.files.map(file => [file.path, file]));
  notes.update(first.revision, firstFiles);
  const target = { path: 'src/a.txt', side: 'new', line: 4, fingerprint: first.files[0].fingerprint };
  assert.equal(notes.save(firstFiles, { ...target, revision: first.revision, comment: 'Check the name\nAny alternatives?' }), true);
  assert.equal(notes.save(firstFiles, {
    path: 'src/b.txt', side: 'new', line: 1, fingerprint: first.files[1].fingerprint,
    revision: first.revision, comment: 'Check the other file'
  }), true);

  notes = new ReviewNotes(JSON.parse(JSON.stringify(notes.savedState())));
  const shifted = 'new header\n' + changed;
  const second = await repo.readSnapshot(new Map([['src/a.txt', shifted]]));
  const secondFiles = new Map(second.files.map(file => [file.path, file]));
  notes.update(second.revision, secondFiles);
  assert.equal(notes.format(), 'src/a.txt:5 - Check the name Any alternatives?\nsrc/b.txt:1 - Check the other file');
  assert.equal(notes.save(secondFiles, { ...target, revision: second.revision, comment: 'Stale click' }), false);

  const third = await repo.readSnapshot(new Map([['src/a.txt', shifted.replace('new target', 'rewritten target')]]));
  notes.update(third.revision, new Map(third.files.map(file => [file.path, file])));
  assert.equal(notes.format(), 'src/b.txt:1 - Check the other file');

  repo.git('commit', '--allow-empty', '-qm', 'new review');
  const fourth = await repo.readSnapshot();
  notes.update(fourth.revision, new Map(fourth.files.map(file => [file.path, file])));
  assert.equal(fourth.files.length, 2, 'the commit leaves the dirty files intact');
  assert.equal(notes.format(), '');
  assert.equal(notes.savedState(), undefined);
});

test('clearing notes removes their saved state and keeps the review ready for new notes', () => {
  const file = { path: 'example.txt', fingerprint: 'diff', hunks: '@@ -1 +1 @@\n-old\n+new\n' };
  const files = new Map([[file.path, file]]);
  const note = { path: file.path, fingerprint: file.fingerprint, side: 'new', line: 1,
    revision: 'head', comment: 'Review this change' };
  const notes = new ReviewNotes();
  notes.update(note.revision, files);
  assert.equal(notes.save(files, note), true);

  const reopened = new ReviewNotes(notes.savedState());
  assert.equal(reopened.clear(), true);
  assert.deepEqual(reopened.list(), []);
  assert.equal(reopened.savedState(), undefined);
  assert.equal(reopened.clear(), false);
  assert.equal(reopened.save(files, note), true);
});

test('notes on repeated lines and deletions only survive when their own change remains', async t => {
  const repo = await repository(t);
  await repo.write('repeat.txt', 'header\nfooter\n');
  await repo.write('removed.txt', 'header\nremoved\nfooter\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  await repo.write('repeat.txt', 'header\nduplicate\nduplicate\nfooter\n');
  await repo.write('removed.txt', 'header\nfooter\n');
  const first = await repo.readSnapshot();
  const files = new Map(first.files.map(file => [file.path, file]));
  const notes = new ReviewNotes();
  notes.update(first.revision, files);

  function save(path, side, line, comment) {
    return notes.save(files, { path, side, line, comment, revision: first.revision,
      fingerprint: files.get(path).fingerprint });
  }

  assert.equal(save('repeat.txt', 'new', 2, 'First'), true);
  assert.equal(save('repeat.txt', 'new', 3, 'Second'), true);
  assert.equal(save('removed.txt', 'old', 2, 'Deletion'), true);
  assert.equal(notes.format(), 'removed.txt:2 - Deletion\nrepeat.txt:2 - First\nrepeat.txt:3 - Second');
  await repo.write('repeat.txt', 'header\nchanged\nduplicate\nfooter\n');
  await repo.write('removed.txt', 'header\nreplacement\nfooter\n');

  const next = await repo.readSnapshot();
  notes.update(next.revision, new Map(next.files.map(file => [file.path, file])));
  assert.equal(notes.format(), 'repeat.txt:3 - Second');
});

test('notes on unchanged lines survive shifted context and disappear when their own line changes', async t => {
  const repo = await repository(t);
  const original = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
  const dirty = original.replace('line 2\n', 'first change\n');
  await repo.write('context.txt', original);
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  await repo.write('context.txt', dirty);

  const notes = new ReviewNotes();
  async function refresh(buffers) {
    const { revision, files } = await repo.readSnapshot(buffers);
    const changedFiles = new Map(files.map(file => [file.path, file]));
    notes.update(revision, changedFiles);
    return changedFiles;
  }

  const files = await refresh();
  const file = files.get('context.txt');
  assert.match(file.hunks, / line 3\n/);
  assert.doesNotMatch(file.hunks, / line 18\n/);
  const lines = await baseFileLines('git', repo.root, file.baseBlob);
  assert.equal(lines.length, 20);

  const target = { path: file.path, revision: notes.revision, fingerprint: file.fingerprint, side: 'new' };
  const visible = { ...target, baseLine: 3, line: 3, comment: 'Visible context' };
  const outside = { ...target, baseLine: 18, line: 18, comment: 'Outside the diff' };
  assert.equal(notes.save(files, visible), true);
  assert.equal(notes.save(files, outside), false);
  assert.equal(notes.save(files, outside, lines.length), true);
  assert.equal(notes.save(files, { ...outside, baseLine: 2, line: 2 }, lines.length), false);

  const shifted = 'inserted line\n' + dirty;
  await refresh(new Map([[file.path, shifted]]));
  assert.equal(notes.format(), 'context.txt:4 - Visible context\ncontext.txt:19 - Outside the diff');
  await refresh(new Map([[file.path, shifted.replace('line 18\n', 'edited line 18\n')]]));
  assert.equal(notes.format(), 'context.txt:4 - Visible context');

  await repo.write(file.path, original);
  assert.equal((await refresh()).size, 0);
  assert.equal(notes.format(), 'context.txt:3 - Visible context');
});

test('Git actions stage the whole working tree and commit with a multiline message', async t => {
  const repo = await repository(t);
  const state = () => gitReviewerState('git', repo.root);
  repo.git('symbolic-ref', 'HEAD', 'refs/heads/work');
  await repo.write('changed.txt', 'before\n');
  await repo.write('gone.txt', 'before\n');
  repo.git('add', '.');
  const unborn = await state();
  assert.equal(unborn.stagedFiles, 2);
  assert.equal(unborn.unpushedCommits, 0);
  repo.git('commit', '-qm', 'base');
  await repo.write('changed.txt', 'after\n');
  await repo.write('added.txt', 'new\n');
  await fs.unlink(path.join(repo.root, 'gone.txt'));

  const context = await gitActionContext('git', repo.root);
  assert.equal(context.branch, 'work');
  assert.equal(context.push, null);
  const run = (action, message) => runGitAction('git', repo.root, { ...context, action, message }, () => {});
  assert.equal((await run('stage')).status, 'All files staged.');
  assert.equal(repo.git('diff', '--cached', '--name-status').trim(), 'A\tadded.txt\nM\tchanged.txt\nD\tgone.txt');
  assert.equal((await state()).stagedFiles, 3);
  assert.equal(repo.git('log', '-1', '--format=%s').trim(), 'base');
  await repo.write('added.txt', 'updated after staging\n');
  const message = 'Update working files\n\nExplain the changes.';
  assert.equal((await run('commit', message)).committed, true);
  assert.equal(repo.git('log', '-1', '--format=%B').trim(), message);
  assert.equal(repo.git('show', 'HEAD:added.txt'), 'updated after staging\n');
  assert.equal(repo.git('status', '--porcelain'), '');
  const committed = await state();
  assert.equal(committed.stagedFiles, 0);
  assert.equal(committed.unpushedCommits, 2);
});

test('Git actions push only the shown branch and retain the commit after a rejected push', async t => {
  const remoteRepo = await repository(t);
  const repo = await repository(t);
  repo.git('symbolic-ref', 'HEAD', 'refs/heads/work');
  repo.git('remote', 'add', 'publish', remoteRepo.root);
  repo.git('config', 'remote.publish.fetch', '+refs/heads/review/*:refs/remotes/published/*');
  repo.git('config', 'branch.work.remote', 'publish');
  repo.git('config', 'branch.work.merge', 'refs/heads/review/destination');
  repo.git('config', 'push.default', 'upstream');
  repo.git('config', 'push.followTags', 'true');
  await repo.write('file.txt', 'original\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  repo.git('tag', '-a', 'base-tag', '-m', 'base tag');
  await repo.write('file.txt', 'publish this\n');

  const context = await gitActionContext('git', repo.root);
  assert.deepEqual(context.push, { remote: 'publish', branch: 'review/destination' });
  const push = message => runGitAction('git', repo.root, { ...context, action: 'push', message }, () => {});
  repo.git('config', 'branch.work.merge', 'refs/heads/another-branch');
  assert.match((await push('Stale action')).status, /push destination changed/);
  assert.equal(repo.git('diff', '--cached', '--name-only'), '');
  assert.equal(repo.git('log', '-1', '--format=%s').trim(), 'base');

  repo.git('config', 'branch.work.merge', 'refs/heads/review/destination');
  const pushed = await push('Publish the change');
  assert.equal(pushed.status, 'Commit pushed to review/destination on publish.');
  const published = remoteRepo.git('rev-parse', 'refs/heads/review/destination');
  assert.equal(published, repo.git('rev-parse', 'HEAD'));
  assert.equal(remoteRepo.git('for-each-ref', '--format=%(refname)').trim(), 'refs/heads/review/destination');
  assert.equal((await gitReviewerState('git', repo.root)).unpushedCommits, 0);

  remoteRepo.git('symbolic-ref', 'HEAD', 'refs/heads/review/destination');
  remoteRepo.git('config', 'receive.denyCurrentBranch', 'refuse');
  await repo.write('file.txt', 'keep the next commit locally\n');
  const rejected = await push('Keep the local commit');
  assert.equal(rejected.committed, true);
  assert.match(rejected.status, /^Commit created locally\. Push failed\./);
  assert.equal(repo.git('log', '-1', '--format=%s').trim(), 'Keep the local commit');
  assert.equal(remoteRepo.git('rev-parse', 'refs/heads/review/destination'), published);
  assert.equal((await gitReviewerState('git', repo.root)).unpushedCommits, 1);
});

test('push-only sends the displayed branch tip without staging or committing', async t => {
  const remote = await repository(t);
  const repo = await repository(t);
  const state = () => gitReviewerState('git', repo.root);
  const push = shown => runGitAction('git', repo.root, { ...shown, action: 'push-only' }, () => {});
  const destination = 'refs/heads/review/publish';
  repo.git('symbolic-ref', 'HEAD', 'refs/heads/work');
  repo.git('remote', 'add', 'fork', remote.root);
  repo.git('config', 'push.default', 'upstream');
  await repo.write('file.txt', 'original\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'Published base');
  repo.git('push', '--set-upstream', 'fork', `HEAD:${destination}`);
  const published = remote.git('rev-parse', destination);
  repo.git('commit', '--allow-empty', '-qm', 'First local commit');
  const stale = await state();
  assert.equal(stale.unpushedCommits, 1);
  repo.git('commit', '--allow-empty', '-qm', 'Second local commit');
  assert.match((await push(stale)).status, /commits to push changed/);
  assert.equal(remote.git('rev-parse', destination), published);

  await repo.write('file.txt', 'staged\n');
  repo.git('add', 'file.txt');
  await repo.write('file.txt', 'unstaged\n');
  const current = await state();
  assert.equal(current.unpushedCommits, 2);
  assert.equal((await push(current)).status, 'Pushed to fork/review/publish.');
  assert.equal(remote.git('rev-parse', destination).trim(), current.head);
  assert.equal(repo.git('rev-parse', 'HEAD').trim(), current.head);
  assert.equal(repo.git('show', ':file.txt'), 'staged\n');
  assert.equal(repo.git('status', '--porcelain'), 'MM file.txt\n');
  const after = await state();
  assert.equal(after.stagedFiles, 1);
  assert.equal(after.unpushedCommits, 0);
});

test('a new push branch counts commits absent from the chosen remote', async t => {
  const repo = await repository(t);
  repo.git('symbolic-ref', 'HEAD', 'refs/heads/work');
  repo.git('remote', 'add', 'origin', repo.root);
  repo.git('remote', 'add', 'fork', repo.root);
  repo.git('config', 'branch.work.pushRemote', 'fork');
  repo.git('commit', '--allow-empty', '-qm', 'Published base');
  repo.git('update-ref', 'refs/remotes/fork/team/main', 'HEAD');
  repo.git('commit', '--allow-empty', '-qm', 'New work');
  repo.git('update-ref', 'refs/remotes/origin/work', 'HEAD');

  const state = await gitReviewerState('git', repo.root);
  assert.deepEqual(state.push, { remote: 'fork', branch: 'work' });
  assert.equal(state.unpushedCommits, 1);
});

test('reviews branch changes from the common ancestor without reading the working tree', async t => {
  const repo = await repository(t);
  await repo.write('shared.txt', 'original\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'ancestor');
  const ancestor = repo.git('rev-parse', 'HEAD').trim();
  repo.git('checkout', '-qb', 'base-branch');
  await repo.write('base-only.txt', 'new on the base\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base branch');
  repo.git('checkout', '-qb', 'topic-branch', ancestor);
  await repo.write('shared.txt', 'topic\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'topic branch');
  const topic = repo.git('rev-parse', 'HEAD').trim();
  await repo.write('shared.txt', 'unsaved on disk\n');
  await repo.write('untracked.txt', 'unrelated\n');

  const refs = await listRefs('git', repo.root);
  const base = refs.find(ref => ref.label === 'base-branch');
  const head = await comparisonEndpoint('git', repo.root, 'topic-branch');
  assert.equal(head.ref, 'refs/heads/topic-branch');
  const comparison = { base, head };
  const introduced = await branchSnapshot('git', repo.root, comparison);
  assert.equal(introduced.revision, `${ancestor}:${topic}`);
  assert.deepEqual(introduced.files.map(file => [file.path, file.status]), [['shared.txt', 'M']]);
  assert.match(introduced.files[0].hunks, /\+topic/);
  assert.doesNotMatch(introduced.files[0].hunks, /unsaved on disk/);
  assert.deepEqual(await branchSnapshot('git', repo.root, comparison, introduced.revision),
    { revision: introduced.revision });
  assert.equal(repo.git('symbolic-ref', '--short', 'HEAD').trim(), 'topic-branch');
  assert.equal(await fs.readFile(path.join(repo.root, 'shared.txt'), 'utf8'), 'unsaved on disk\n');
});

test('fetches two GitHub PR refs from configured remotes and can refresh a changed PR tip', async t => {
  const remote = await repository(t);
  await remote.write('readme.txt', 'ancestor\n');
  remote.git('add', '.');
  remote.git('commit', '-qm', 'ancestor');
  remote.git('update-ref', 'refs/pull/42/head', 'HEAD');
  await remote.write('readme.txt', 'updated in second PR\n');
  remote.git('commit', '-qam', 'second pull request');
  remote.git('update-ref', 'refs/pull/43/head', 'HEAD');

  const repo = await repository(t);
  await repo.write('mine.txt', 'keep my changes\n');
  repo.git('add', '.');
  const githubUrl = 'https://github.com/example/project.git';
  repo.git('remote', 'add', 'origin', githubUrl);
  repo.git('config', `url.${pathToFileURL(remote.root).href}.insteadOf`, githubUrl);

  const base = await comparisonEndpoint('git', repo.root, '#42');
  const head = await comparisonEndpoint('git', repo.root, 'https://github.com/Example/Project/pull/43/files');
  await assert.rejects(comparisonEndpoint('git', repo.root, 'https://github.com/another/project/pull/42'),
    /does not match a Git remote/);
  const comparison = { base, head };
  await fetchPullRequestRefs('git', repo.root, comparison);
  const first = await branchSnapshot('git', repo.root, comparison);
  assert.equal(first.files.length, 1);
  assert.match(first.files[0].hunks, /\+updated in second PR/);
  assert.equal(repo.git('ls-files').trim(), 'mine.txt');
  assert.equal(repo.git('for-each-ref', 'refs/heads', 'refs/remotes'), '', 'only private refs were fetched');

  remote.git('update-ref', 'refs/pull/42/head', 'HEAD');
  await fetchPullRequestRefs('git', repo.root, comparison);
  const updated = await branchSnapshot('git', repo.root, comparison);
  assert.notEqual(updated.revision, first.revision);
  assert.deepEqual(updated.files, []);
});
