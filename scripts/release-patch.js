const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { gitActionContext } = require('../src/git-actions');

const root = path.resolve(__dirname, '..');

function run(command, ...args) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' });
}

function npm(...args) {
  if (process.env.npm_execpath) run(process.execPath, process.env.npm_execpath, ...args);
  else run('npm', ...args);
}

async function release() {
  const { branch, push, pushReason } = await gitActionContext('git', root);
  if (!push) throw new Error(pushReason);
  console.log(`Releasing ${branch} to ${push.remote}/${push.branch}.`);

  const manifest = path.join(root, 'package.json');
  const versionFiles = [manifest, path.join(root, 'package-lock.json'), path.join(root, 'npm-shrinkwrap.json')]
    .filter(file => fs.existsSync(file)).map(file => [file, fs.readFileSync(file)]);
  const dist = path.join(root, 'dist');
  fs.mkdirSync(dist, { recursive: true });
  const staging = fs.mkdtempSync(path.join(dist, '.release-'));
  let built = false;

  try {
    npm('version', 'patch', '--no-git-tag-version');
    const { name, version } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const filename = `${name}-${version}.vsix`;
    const packageFile = path.join(staging, filename);
    npm('run', 'package:vsix', '--', '--out', packageFile);
    const current = await gitActionContext('git', root);
    if (current.branch !== branch || current.push?.remote !== push.remote || current.push?.branch !== push.branch) {
      throw new Error('The branch or push destination changed during packaging.');
    }
    fs.renameSync(packageFile, path.join(dist, filename));
    built = true;

    for (const entry of fs.readdirSync(dist, { withFileTypes: true })) {
      if (entry.isFile() && entry.name !== filename && entry.name.startsWith(`${name}-`) && entry.name.endsWith('.vsix')) {
        fs.unlinkSync(path.join(dist, entry.name));
      }
    }

    run('git', 'add', '--all');
    run('git', 'commit', '-m', `Release v${version}`);
    try {
      run('git', 'push', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no',
        '--', push.remote, `HEAD:refs/heads/${push.branch}`);
    } catch (error) {
      console.error(`Release v${version} was committed locally. Retry pushing that commit to ${push.remote}/${push.branch}.`);
      throw error;
    }
    console.log(`Released v${version}. Package at dist/${filename}`);
  } finally {
    if (!built) {
      for (const [file, content] of versionFiles) fs.writeFileSync(file, content);
    }
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

release().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
