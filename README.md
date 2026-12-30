# Repo Search

Browse and search the files of a GitHub repository within VS Code, and open
copies of them.

## Usage

1. Set `repoSearch.githubOwner` and `repoSearch.githubRepository` in Settings.
2. Click the Repo Search icon in the Activity Bar.
3. Sign in to GitHub when prompted.
4. Browse the file tree, or search file names, paths and contents. Use
   **Languages** to narrow either one to the languages you tick.
5. Select a file to open a temporary copy of it.

In the language dropdown, tick one or more available languages, choose
**Current file language**, or choose **Show all languages**. If no file is
open, the current-file filter shows all files.

The **Repo Search: Search** command in the Command Palette also works.

File icons are from Seti, VS Code's default file icon theme, whichever theme you
have selected. See [Credits](#credits).

Files are downloaded when first needed and again every
`repoSearch.refreshSchedule` days (checked at startup), or at every startup if
`repoSearch.refreshOnStartup` is enabled. Use the **Refresh** icon at the top of
the sidebar to update sooner, or the **gear** icon beside it to open the
extension's settings. Binary files and files over 5 MB are left out.

Repository access is required.

## How to install

1. Ctrl + SHift + P > Extensions: install from VSIX > Repo-Search.vsix

## How to build yourself

1. Requires Node.js to be installed
2. run from the extension folder in terminal:  npm install --include=dev
3. run from the extension folder in terminal:  npm run package
4. say 'y' when prompted about LICENCE not found
5. Ctrl + SHift + P > Extensions: install from VSIX > Repo-Search.vsix

A push to `main` that changes the version in `package.json`, or edits the
workflow, triggers a GitHub Action that packages the extension, publishes it to
the VS Code Marketplace, and creates a GitHub Release containing the VSIX. The
workflow can also be run manually from the Actions tab. An already published
version or existing release is skipped. Nothing is published if `npm test` fails.

To update the file icons to those of another VS Code release, run
`npm run update-seti -- <version>` (for example `1.151.1`), then `npm test`.
`media/seti/VERSION.txt` records the release in use.

## Credits

- File icons: [Seti UI](https://github.com/jesseweed/seti-ui) by Jesse Weed, as
  packaged with VS Code. MIT License; see the
  [notices](media/seti/ThirdPartyNotices.txt).
- Interface icons: [Codicons](https://github.com/microsoft/vscode-codicons) by
  Microsoft, used unmodified under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).