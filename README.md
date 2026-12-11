# Kalia

Kalia is a dark theme for [Visual Studio Code](https://code.visualstudio.com/).

- Pastel colors near monochromic. Contextual syntax-highlighting.
- Balanced contrast. Carefully selected styling to help you focus on the code's flow.

![Kalia VSCode Theme](./kalia.png)

## Installation

Install [Kalia from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=krasimir.kalia), then select **Kalia** from the **Preferences: Color Theme** picker.

## How to develop the theme

1. Open this folder in VS Code and press **F5** to launch the Extension Development Host.
2. Select **Kalia** from the **Preferences: Color Theme** picker in the new window.
3. Open a file from `demo/` or your own project in that window. Edit `themes/Kalia-color-theme.json` in the original window to preview changes live.

## Package a local build

With Node.js 22 or newer, run `npm run release` to create a `.vsix` in `dist/`. In VS Code, run **Extensions: Install from VSIX** and select that file.
