const { createHash } = require('node:crypto');
const { git, resolveCommit } = require('./git-review');

async function listRefs(executable, root) {
  const output = await git(executable, root, [
    'for-each-ref', '--format=%(refname)%09%(symref)', 'refs/heads', 'refs/remotes', 'refs/tags'
  ]);
  const refs = [{ label: 'HEAD', description: 'Current commit', ref: 'HEAD' }];
  const kinds = new Map([
    ['heads', 'Local branch'], ['remotes', 'Remote-tracking branch'], ['tags', 'Tag']
  ]);
  for (const line of output.trimEnd().split('\n')) {
    if (!line) continue;
    const [ref, symbolic] = line.split('\t');
    if (symbolic) continue;
    const [, kind, label] = /^refs\/([^/]+)\/(.+)$/.exec(ref);
    refs.push({ ref, label, description: kinds.get(kind) });
  }
  return refs;
}

function repositoryIdentity(host, pathname) {
  const path = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  return { host: host.toLowerCase(), path: path.toLowerCase() };
}

function remoteIdentity(url) {
  if (url.includes('://')) {
    const { host, pathname } = new URL(url);
    return repositoryIdentity(host, pathname);
  }
  const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(url);
  if (scp) return repositoryIdentity(scp[1], scp[2]);
}

async function repositoryRemotes(executable, root) {
  const output = await git(executable, root, ['config', '--get-regexp', '^remote\\..*\\.url$'],
    { allowedExit: [1] });
  const remotes = new Map();
  for (const line of output.trimEnd().split('\n')) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line);
    if (!match || remotes.has(match[1])) continue;
    try {
      const identity = remoteIdentity(match[2]);
      if (identity) remotes.set(match[1], { name: match[1], ...identity });
    } catch {
      // Ignore malformed remote URLs when looking for a PR source.
    }
  }
  return [...remotes.values()];
}

async function pullRequestEndpoint(executable, root, input) {
  const number = /^#([1-9]\d*)$/.exec(input)?.[1];
  let identity;
  let id = number;
  if (!number && /^https?:\/\//i.test(input)) {
    const url = new URL(input);
    const match = /^\/(.+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(url.pathname);
    if (!match) throw new Error('Enter a GitHub review URL, such as a link ending in /pull/123.');
    identity = repositoryIdentity(url.host, match[1]);
    id = match[2];
  }
  if (!id) return undefined;

  const remotes = await repositoryRemotes(executable, root);
  const matches = identity
    ? remotes.filter(remote => remote.host === identity.host && remote.path === identity.path)
    : remotes.filter(remote => remote.host === 'github.com');
  const remote = matches.find(candidate => candidate.name === 'origin') ||
    ((identity || matches.length === 1) ? matches[0] : undefined);
  if (!remote) {
    throw new Error(identity
      ? 'This review link does not match a Git remote in the selected project.'
      : 'Use the full GitHub review URL for a configured Git remote.');
  }
  const key = createHash('sha256').update(JSON.stringify([remote.name, remote.host, remote.path])).digest('hex').slice(0, 16);
  return {
    label: `${remote.name}#${id}`,
    ref: `refs/kalia/pull/${key}/${id}`,
    pullRequest: { remote: remote.name, id }
  };
}

async function comparisonEndpoint(executable, root, input) {
  const pullRequest = await pullRequestEndpoint(executable, root, input);
  if (pullRequest) return pullRequest;
  await resolveCommit(executable, root, input);
  if (input === 'HEAD') return { label: input, ref: input };
  const fullName = (await git(executable, root, ['rev-parse', '--symbolic-full-name', '--verify', input],
    { allowedExit: [1] })).trim();
  return { label: input, ref: fullName || input };
}

async function fetchPullRequestRefs(executable, root, comparison) {
  const endpoints = new Map([comparison.base, comparison.head]
    .filter(endpoint => endpoint.pullRequest)
    .map(endpoint => [endpoint.ref, endpoint.pullRequest]));
  for (const [ref, { remote, id }] of endpoints) {
    const args = ['--no-tags', '--no-prune', '--no-recurse-submodules', '--refmap='];
    const refspec = `+refs/pull/${id}/head:${ref}`;
    try {
      await git(executable, root, ['fetch', ...args, '--no-write-fetch-head', '--', remote, refspec]);
    } catch (error) {
      // Older Git versions always write FETCH_HEAD.
      if (!/unknown option.*no-write-fetch-head/.test(error.stderr || '')) throw error;
      await git(executable, root, ['fetch', ...args, '--', remote, refspec]);
    }
  }
}

module.exports = { comparisonEndpoint, fetchPullRequestRefs, listRefs };
