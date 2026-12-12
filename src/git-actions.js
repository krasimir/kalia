const { git } = require('./git-review');

const heads = 'refs/heads/';

async function currentBranch(executable, root) {
  const ref = (await git(executable, root, ['symbolic-ref', '--quiet', 'HEAD'], { allowedExit: [1] })).trim();
  return ref.startsWith(heads) ? ref.slice(heads.length) : '';
}

async function gitActionContext(executable, root) {
  const branch = await currentBranch(executable, root);
  if (!branch) return { branch, push: null, pushReason: 'Check out a branch to push.' };

  const [remoteList, config] = await Promise.all([
    git(executable, root, ['remote']),
    git(executable, root, ['config', '--null', '--get-regexp',
      '^(branch\\..*\\.(remote|pushremote|merge)|remote\\.pushdefault|push\\.default)$'], { allowedExit: [1] })
  ]);
  const remotes = remoteList.split('\n').filter(Boolean);
  const values = new Map(config.split('\0').filter(Boolean).map(entry => {
    const split = entry.indexOf('\n');
    return [entry.slice(0, split), entry.slice(split + 1)];
  }));
  const upstreamRemote = values.get(`branch.${branch}.remote`);
  const upstreamRef = values.get(`branch.${branch}.merge`);
  const remote = values.get(`branch.${branch}.pushremote`) || values.get('remote.pushdefault') ||
    (upstreamRemote !== '.' && upstreamRemote) || (remotes.length === 1 ? remotes[0] : 'origin');
  if (!remotes.includes(remote)) {
    return { branch, push: null, pushReason: 'Configure a push remote to enable pushing.' };
  }

  const followsUpstream = remote === upstreamRemote && upstreamRef?.startsWith(heads) && values.get('push.default') !== 'current';
  return { branch, push: { remote, branch: followsUpstream ? upstreamRef.slice(heads.length) : branch } };
}

async function pushTrackingRef(executable, root, { remote, branch }) {
  const ref = `${heads}${branch}`;
  const fetchSpecs = await git(executable, root, ['config', '--null', '--get-all', `remote.${remote}.fetch`], { allowedExit: [1] });
  for (const spec of fetchSpecs.split('\0')) {
    const [source, destination] = spec.replace(/^\+/, '').split(':');
    if (!destination) continue;
    if (source === ref) return destination;
    const wildcard = source.indexOf('*');
    if (wildcard < 0) continue;
    const prefix = source.slice(0, wildcard);
    const suffix = source.slice(wildcard + 1);
    if (ref.startsWith(prefix) && ref.endsWith(suffix) && ref.length >= prefix.length + suffix.length) {
      return destination.replace('*', () => ref.slice(prefix.length, ref.length - suffix.length));
    }
  }
  return `refs/remotes/${remote}/${branch}`;
}

async function gitReviewerState(executable, root) {
  const [context, staged, revision] = await Promise.all([
    gitActionContext(executable, root),
    git(executable, root, ['diff', '--cached', '--name-only', '-z', '--no-ext-diff',
      '--ignore-submodules=none', '--diff-filter=ACDMRT', '--']),
    git(executable, root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowedExit: [1] })
  ]);
  const head = revision.trim();
  const stagedFiles = staged.split('\0').filter(Boolean).length;
  if (!head) return { ...context, stagedFiles, unpushedCommits: 0 };

  const { push } = context;
  let published = '--remotes';
  if (push) {
    const tracking = await pushTrackingRef(executable, root, push);
    const trackedCommit = await git(executable, root, ['rev-parse', '--verify', '--quiet', `${tracking}^{commit}`], { allowedExit: [1] });
    // A branch with no tracking ref can share history already published to this remote.
    published = trackedCommit.trim() || `--remotes=${push.remote}`;
  }
  const ahead = await git(executable, root, ['rev-list', '--count', head, '--not', published, '--']);
  return { ...context, head, stagedFiles, unpushedCommits: Number(ahead.trim()) };
}

async function runGitAction(executable, root, request, report) {
  const { action, branch, push } = request;
  const pushes = action === 'push' || action === 'push-only';
  const message = typeof request.message === 'string' ? request.message.trim() : '';
  if (!['stage', 'commit', 'push', 'push-only'].includes(action)) return { status: 'Unknown Git action.' };
  if ((action === 'commit' || action === 'push') && !message) return { status: 'Enter a commit message.' };

  async function checkContext() {
    if (!pushes) {
      if (await currentBranch(executable, root) !== branch) throw new Error('The checked-out branch changed. Open the action again.');
      return;
    }
    const current = await gitActionContext(executable, root);
    if (current.branch !== branch || !current.push ||
        current.push.remote !== push?.remote || current.push.branch !== push?.branch) {
      throw new Error('The push destination changed. Review it and try again.');
    }
  }

  let step = 'Git action';
  let staged = false;
  let committed = false;
  try {
    await checkContext();

    if (action !== 'push-only') {
      step = 'Staging';
      report('Staging files…');
      await git(executable, root, ['add', '--all', '--']);
      staged = true;
      if (action === 'stage') return { status: 'All files staged.', transient: true };

      step = 'Commit';
      report('Creating commit…');
      await checkContext();
      await git(executable, root, ['commit', '--file=-'], { input: message });
      committed = true;
      if (action === 'commit') return { status: 'Commit created.', committed };
    }

    step = 'Push';
    const commit = (await git(executable, root, ['rev-parse', '--verify', `${heads}${branch}`])).trim();
    if (action === 'push-only' && commit !== request.head) {
      throw new Error('The commits to push changed. Review the updated count and try again.');
    }
    await checkContext();
    report(`Pushing to ${push.branch} on ${push.remote}…`);
    await git(executable, root, ['push', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no',
      '--', push.remote, `${commit}:${heads}${push.branch}`], { env: { GIT_TERMINAL_PROMPT: '0' } });
    const status = committed ? `Commit pushed to ${push.branch} on ${push.remote}.` : `Pushed to ${push.remote}/${push.branch}.`;
    return { status, committed, transient: true };
  } catch (error) {
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message;
    const completed = committed ? 'Commit created locally. ' : staged ? 'Files staged. ' : '';
    return { status: `${completed}${step} failed. ${detail}`, committed };
  }
}

module.exports = { gitActionContext, gitReviewerState, runGitAction };
