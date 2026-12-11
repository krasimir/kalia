const vscode = require('vscode');

const darkTheme = 'Kalia';
const lightTheme = 'Kalia Light';
const lightSetting = 'useLightTheme';

function registerThemeToggle(context) {
  const { Global, Workspace } = vscode.ConfigurationTarget;
  const settings = () => vscode.workspace.getConfiguration('kalia');
  let preference = settings().inspect(lightSetting);
  let pending = Promise.resolve();

  function enqueue(update) {
    pending = pending.then(update).catch(error => {
      void vscode.window.showWarningMessage(`Could not update the Kalia theme. ${error.message}`);
    });
  }

  function applyTheme(useLight, target) {
    const config = vscode.workspace.getConfiguration('workbench');
    const current = config.inspect('colorTheme');
    const selected = target === Workspace ? current.workspaceValue : current.globalValue;
    const theme = useLight ? lightTheme : darkTheme;
    if (selected !== theme) return config.update('colorTheme', theme, target);
  }

  function syncFromPicker() {
    const config = vscode.workspace.getConfiguration('workbench');
    const selected = config.get('colorTheme');
    if (selected !== darkTheme && selected !== lightTheme) return;

    const inWorkspace = config.inspect('colorTheme').workspaceValue !== undefined;
    const current = settings().inspect(lightSetting);
    // Keep an existing workspace preference in sync without adding settings to
    // a repository just because it selected a theme.
    if (inWorkspace && current.workspaceValue === undefined) return;
    const useLight = selected === lightTheme;
    const checked = inWorkspace ? current.workspaceValue : (current.globalValue ?? current.defaultValue);
    if (checked !== useLight) return settings().update(lightSetting, useLight, inWorkspace ? Workspace : Global);
  }

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration(`kalia.${lightSetting}`)) {
      const previous = preference;
      preference = settings().inspect(lightSetting);
      if (preference.workspaceValue !== previous.workspaceValue) {
        const useLight = preference.workspaceValue ?? preference.globalValue ?? preference.defaultValue;
        enqueue(() => applyTheme(useLight, Workspace));
      } else if (preference.globalValue !== previous.globalValue) {
        const useLight = preference.globalValue ?? preference.defaultValue;
        enqueue(() => applyTheme(useLight, Global));
      }
    } else if (event.affectsConfiguration('workbench.colorTheme')) {
      enqueue(syncFromPicker);
    }
  }));
  enqueue(syncFromPicker);
}

function activate(context) {
  registerThemeToggle(context);
  for (const command of ['kalia.openCodeReviewer', 'kalia.reviewBranch']) {
    context.subscriptions.push(vscode.commands.registerCommand(command, () =>
      vscode.window.showInformationMessage('Open a VS Code workspace with access to Git to use the Code Reviewer.')
    ));
  }
}

module.exports = { activate, registerThemeToggle };
