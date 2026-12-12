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

async function runGitAction(executable, root, request, report) {
  const { action, branch, push } = request;
  const message = typeof request.message === 'string' ? request.message.trim() : '';
  if (!['stage', 'commit', 'push'].includes(action)) return { status: 'Unknown Git action.' };
  if (action !== 'stage' && !message) return { status: 'Enter a commit message.' };

  async function checkContext() {
    if (action !== 'push') {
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

    step = 'Staging';
    report('Staging files…');
    await git(executable, root, ['add', '--all', '--']);
    staged = true;
    if (action === 'stage') return { status: 'All files staged.' };

    step = 'Commit';
    report('Creating commit…');
    await checkContext();
    await git(executable, root, ['commit', '--file=-'], { input: message });
    committed = true;
    if (action === 'commit') return { status: 'Commit created.', committed };

    step = 'Push';
    report(`Pushing to ${push.branch} on ${push.remote}…`);
    const commit = (await git(executable, root, ['rev-parse', '--verify', `${heads}${branch}`])).trim();
    await checkContext();
    await git(executable, root, ['push', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no',
      '--', push.remote, `${commit}:${heads}${push.branch}`], { env: { GIT_TERMINAL_PROMPT: '0' } });
    return { status: `Commit pushed to ${push.branch} on ${push.remote}.`, committed };
  } catch (error) {
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message;
    const completed = committed ? 'Commit created locally. ' : staged ? 'Files staged. ' : '';
    return { status: `${completed}${step} failed. ${detail}`, committed };
  }
}

module.exports = { gitActionContext, runGitAction };
