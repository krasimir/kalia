# Kalia

Kalia brings two color themes and a Git code reviewer to Visual Studio Code. Switch between **Kalia** and **Kalia Light**, or review a project’s working-tree changes and collect notes in a single editor tab.

## Install

Install [Kalia from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=krasimir.kalia). Kalia requires VS Code 1.74 or newer.

## Color themes

Open **Extensions → Kalia → Extension Settings** and toggle **Use Light Theme**. You can also choose either theme from **Preferences: Color Theme** in the Command Palette.

If VS Code follows your system appearance, select **Kalia** and **Kalia Light** as its preferred dark and light themes.

### Kalia

A near-black workbench with muted syntax colors and pastel highlights.

![Kalia dark theme showing TypeScript in VS Code](./kalia.png)

### Kalia Light

A warm ivory editor with charcoal text, teal functions, plum keywords, and green strings.

![Kalia Light showing the same TypeScript file in VS Code](./screenshots/kalia-light.png)

## Code Reviewer

Run **Kalia: Open Code Reviewer** from the Command Palette and pick a Git project in your workspace. The reviewer compares `HEAD` with the working tree, including staged and unstaged changes, untracked files, and unsaved edits.

![Kalia Code Reviewer showing a split Git diff, change totals, and the file checklist inside an editor tab](./screenshots/code-reviewer.png)

- **Read the diff.** See file and line totals, then switch between **Split** and **Inline** layouts. The current file's header stays at the top as you scroll through its diff. Use **↗** in the header to open the file from your current checkout in an editor.
- **Track your review.** Check a file in its diff header or the sidebar, or check an entire folder in the sidebar. Reviewed diffs are hidden, and a file returns if you edit it again.
- **Leave notes.** Use **+** beside a line, or choose **Show full file** to reach unchanged lines outside the diff. Save with **Shift+Enter**, **Cmd+S** on macOS, or **Ctrl+S** on Windows and Linux.

Open **Notes → Copy All** to copy one `file:line - comment` entry per line for a handoff. Use **Clear** to delete all saved notes in the current review. Notes live in local VS Code storage for each repo. Kalia removes a note when its line changes or can no longer be identified and clears the repo’s notes when `HEAD` changes. The reviewer needs Git access and a trusted workspace.

Use the Git toolbar above **Changed Files** to stage all saved changes in the repository, stage and commit with a message, or stage, commit and push. Hover an icon to see what it does. Submit the commit form with **Shift+Enter**, **Cmd+S**, or **Ctrl+S**. The push form shows its destination branch and remote before you submit.

The toolbar shows the checked-out branch (hover it for the repository), staged files, and unpushed commits based on local remote-tracking data. When there are unpushed commits, a push icon with their count sends them to the remote and branch named in its tooltip.

### Review a branch

Run **Kalia: Review a Branch**, or click **Review… → Review a Branch** in an open reviewer tab. Pick the base branch first, then the branch whose changes you want to review. Kalia shows what the review branch introduces since it diverged from the base. If the review is empty, use **Swap Branches** to check the opposite direction.

You can select local branches, remote-tracking branches, tags, or commit SHAs. GitHub review URLs for configured remotes and numbers such as `#123` also work. The review opens in a separate tab with its own checks and notes. Use refresh to fetch the latest GitHub refs without switching branches.

## Develop locally

Open this repo in VS Code and press **F5** to launch the Extension Development Host. Use the files in [`demo/`](./demo/) to preview theme changes, or open a Git repository in that window to try the reviewer.

Run `npm test` to check the reviewer. With Node.js 22 or newer, run `npm run release` to create a VSIX in `dist/`. Install it with **Extensions: Install from VSIX**.

Run `npm run release:patch` to bump the patch version, build the VSIX, remove older Kalia packages from `dist/`, and commit all non-ignored changes in the repository. The command pushes the release commit to the current branch's configured push destination. If the push fails, retry pushing the local release commit.
