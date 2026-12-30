const vscode = require('vscode');
const AdmZip = require('adm-zip');
const path = require('path');
const ignore = require('ignore');
const { randomBytes } = require('crypto');
const { fileIcon, iconStyles } = require('./seti');

const INDEX_FILE = 'index.json';
const LEGACY_STATE_KEYS = ['repoSearch.index.v1', 'repoSearch.indexMeta.v1'];
const MAX_FILE_BYTES = 5 * 1024 * 1024;

let loadedIndex;
let pendingRefresh;
let lastError;
let filesView;
let viewVersion = 0;

const FALLBACK_LANGUAGE_BY_EXTENSION = {
  '.sql': 'sql',
  '.r': 'r',
  '.py': 'python',
  '.sas': 'sas',
  '.jl': 'julia',
};


const LANGUAGE_BY_EXTENSION = buildLanguageMap();

// Files such as Dockerfile get their language, and so their icon, from their name.
const LANGUAGE_BY_FILE_NAME = new Map(
  vscode.extensions.all
    .flatMap(extension => extension.packageJSON?.contributes?.languages ?? [])
    .flatMap(language => (language.filenames ?? [])
      .map(name => [name.toLowerCase(), language.id]))
);

function iconFor(file) {
  const name = path.posix.basename(file.path).toLowerCase();
  return fileIcon(file.path, LANGUAGE_BY_FILE_NAME.get(name) ?? file.language);
}

function buildLanguageMap() {
  const map = {};

  // Load language mappings contributed by VS Code and installed extensions.
  for (const extension of vscode.extensions.all) {
    const languages =
      extension.packageJSON?.contributes?.languages ?? [];

    for (const language of languages) {
      if (!language.id) {
        continue;
      }

      for (const fileExtension of language.extensions ?? []) {
        map[String(fileExtension).toLowerCase()] = language.id;
      }
    }
  }

  /*
   * Apply the canonical mappings last.
   *
   * This guarantees that the repository's supported extensions use
   * consistent language IDs, regardless of which VS Code extensions
   * happen to be installed.
   */
  Object.assign(map, FALLBACK_LANGUAGE_BY_EXTENSION);

  return map;
}

function getSettings() {
  const config = vscode.workspace.getConfiguration('repoSearch');

  const configuredIgnore = config.get('ignore', ["ARCHIVE/"]);

  return {
    refreshOnStartup: config.get('refreshOnStartup', false),

    refreshSchedule: Math.min(
      Math.max(1, Number(config.get('refreshSchedule', 7)) || 7),
      365
    ),

    owner: config.get('githubOwner', '').trim(),
    repo: config.get('githubRepository', '').trim(),
    branch: config.get('githubBranch', 'main').trim() || 'main',

    repositoryPath: config
      .get('repositoryPath', '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, ''),

    indexLanguageFilter: config
      .get('indexLanguageFilter', [])
      .map(value => {
        const extension = String(value).trim().toLowerCase();
        return extension.startsWith('.') ? extension : `.${extension}`;
      })
      .filter(Boolean),

    maximumResults: Math.min(
      Math.max(1, Number(config.get('maximumResults', 100)) || 100),
      1000
    ),

    searchLanguageFilter: config
      .get('searchLanguageFilter', ['sql'])
      .map(value => String(value).trim().toLowerCase())
      .filter(Boolean),

    ignore: Array.isArray(configuredIgnore)
      ? configuredIgnore
          .map(value => String(value).trim())
          .filter(Boolean)
      : []
  };
}

function validateSettings(settings) {
  if (!settings.owner || !settings.repo) {
    throw new Error('Set repoSearch.githubOwner and repoSearch.githubRepository in VS Code Settings first.');
  }
}

function createIgnoreMatcher(patterns = []) {
  const matcher = ignore();

  if (patterns.length > 0) {
    matcher.add(patterns);
  }

  return matcher;
}

function isIgnoredPath(relativePath, ignoreMatcher) {
  const normalisedPath = normaliseZipPath(relativePath)
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');

  if (!normalisedPath) {
    return false;
  }

  return ignoreMatcher.ignores(normalisedPath);
}

async function githubRequest(url, token, accept = 'application/vnd.github+json') {
  const response = await fetch(url, {
    headers: {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'repo-search-vscode-extension'
    }
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GitHub request failed (${response.status}): ${detail.slice(0, 500)}`);
  }

  return response;
}

function normaliseZipPath(entryName) {
  return entryName.replace(/\\/g, '/').replace(/^\/+/, '');
}

function detectLanguage(filePath) {
  const extension = path.posix.extname(
    normaliseZipPath(filePath)
  ).toLowerCase();

  return LANGUAGE_BY_EXTENSION[extension] ?? 'plaintext';
}

function isAllowedFile(relativePath, settings, ignoreMatcher) {
  const normalisedPath = normaliseZipPath(relativePath)
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');

  if (!normalisedPath) {
    return false;
  }

  // Apply ignore rules first. This avoids extension checking and,
  // more importantly, prevents entry.getData() from being called.
  if (isIgnoredPath(normalisedPath, ignoreMatcher)) {
    return false;
  }

  if (settings.repositoryPath) {
    const isWithinRepositoryPath =
      normalisedPath === settings.repositoryPath ||
      normalisedPath.startsWith(`${settings.repositoryPath}/`);

    if (!isWithinRepositoryPath) {
      return false;
    }
  }

  const extension = path.posix.extname(normalisedPath).toLowerCase();

  return (
    !settings.indexLanguageFilter.length ||
    settings.indexLanguageFilter.includes(extension)
  );
}

function decodeTextFile(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    buffer = Buffer.from(buffer);
  }

  // Empty file
  if (buffer.length === 0) {
    return '';
  }

  // UTF-8 BOM: EF BB BF
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xEF &&
    buffer[1] === 0xBB &&
    buffer[2] === 0xBF
  ) {
    return buffer.subarray(3).toString('utf8');
  }

  // UTF-16 little-endian BOM: FF FE
  if (
    buffer.length >= 2 &&
    buffer[0] === 0xFF &&
    buffer[1] === 0xFE
  ) {
    return buffer.subarray(2).toString('utf16le');
  }

  // UTF-16 big-endian BOM: FE FF
  if (
    buffer.length >= 2 &&
    buffer[0] === 0xFE &&
    buffer[1] === 0xFF
  ) {
    const content = Buffer.from(buffer.subarray(2));

    // Node supports UTF-16LE directly, so swap the bytes first.
    if (content.length % 2 !== 0) {
      return content.subarray(0, content.length - 1)
        .swap16()
        .toString('utf16le');
    }

    return content.swap16().toString('utf16le');
  }

  /*
   * Some UTF-16 files have no BOM. Detect them by looking for null
   * bytes in alternating positions.
   */
  const sampleLength = Math.min(buffer.length, 4096);
  let evenNulls = 0;
  let oddNulls = 0;
  let evenPositions = 0;
  let oddPositions = 0;

  for (let index = 0; index < sampleLength; index += 1) {
    if (index % 2 === 0) {
      evenPositions += 1;

      if (buffer[index] === 0) {
        evenNulls += 1;
      }
    } else {
      oddPositions += 1;

      if (buffer[index] === 0) {
        oddNulls += 1;
      }
    }
  }

  const evenNullRatio = evenPositions
    ? evenNulls / evenPositions
    : 0;

  const oddNullRatio = oddPositions
    ? oddNulls / oddPositions
    : 0;

  // ASCII-like UTF-16LE typically has nulls in odd byte positions.
  if (oddNullRatio > 0.3 && evenNullRatio < 0.1) {
    return buffer.toString('utf16le');
  }

  // ASCII-like UTF-16BE typically has nulls in even byte positions.
  if (evenNullRatio > 0.3 && oddNullRatio < 0.1) {
    const content = Buffer.from(
      buffer.subarray(0, buffer.length - (buffer.length % 2))
    );

    return content.swap16().toString('utf16le');
  }

  // Ordinary UTF-8 file without a BOM.
  return buffer.toString('utf8');
}

async function rebuildIndex(context, options = {}) {
  const interactive = options.interactive ?? true;

  const settings = getSettings();
  validateSettings(settings);

  const ignoreMatcher = createIgnoreMatcher(settings.ignore);
  const token = await getGitHubToken(interactive);

  if (!token) {
    throw new Error(
      'No existing GitHub session. Run Repo Search: Refresh Index to sign in.'
    );
  }

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Refreshing Repo Search',
      cancellable: false
    },
    async progress => {
      progress.report({ message: 'Downloading repository...' });

      const archiveUrl = `https://api.github.com/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}/zipball/${encodeURIComponent(settings.branch)}`;
      const response = await githubRequest(archiveUrl, token, 'application/vnd.github+json');
      const zipBuffer = Buffer.from(await response.arrayBuffer());
      const zip = new AdmZip(zipBuffer);
      const entries = zip.getEntries();

      const rootPrefix = entries.length
        ? normaliseZipPath(entries[0].entryName).split('/')[0] + '/'
        : '';

      const index = [];
      let processed = 0;
      let skipped = 0;

      for (const entry of entries) {
        if (entry.isDirectory) {
          continue;
        }

        let relativePath = normaliseZipPath(entry.entryName);

        if (rootPrefix && relativePath.startsWith(rootPrefix)) {
          relativePath = relativePath.slice(rootPrefix.length);
        }

        if (!isAllowedFile(relativePath, settings, ignoreMatcher)) {
          continue;
        }

        if (entry.header.size > MAX_FILE_BYTES) {
          skipped += 1;
          continue;
        }

        const content = decodeTextFile(entry.getData());

        // Text never contains NUL once decoded, so this is a binary file.
        if (content.includes('\u0000')) {
          skipped += 1;
          continue;
        }

        index.push({
          name: path.posix.basename(relativePath),
          path: relativePath,
          language: detectLanguage(relativePath),
          content
        });

        processed += 1;

        if (processed % 100 === 0) {
          progress.report({
            message: `Indexing files... ${processed} indexed`
          });
        }
      }

      const meta = {
        refreshOnStartup: settings.refreshOnStartup,
        refreshSchedule: settings.refreshSchedule,
        owner: settings.owner,
        repo: settings.repo,
        branch: settings.branch,
        repositoryPath: settings.repositoryPath,
        indexLanguageFilter: settings.indexLanguageFilter,
        searchLanguageFilter: settings.searchLanguageFilter,
        ignore: settings.ignore,
        refreshedAt: new Date().toISOString()
      };

      const languageCounts = index.reduce((counts, file) => {
        counts[file.language] = (counts[file.language] ?? 0) + 1;
        return counts;
      }, {});

      console.log('Repo Search language mappings:', languageCounts);

      const data = { meta, files: index };
      await saveIndex(context, data);

      const skippedNote = skipped
        ? ` Skipped ${skipped} binary or oversized files.`
        : '';
      vscode.window.showInformationMessage(
        `Repo Search indexed ${index.length} files.${skippedNote}`
      );
      return data;
    }
  );
}

// Kept in a file because whole repositories are too large for globalState.
async function saveIndex(context, data) {
  const indexUri = vscode.Uri.joinPath(context.globalStorageUri, INDEX_FILE);
  const tempUri = vscode.Uri.joinPath(context.globalStorageUri, `${INDEX_FILE}.tmp`);

  await vscode.workspace.fs.createDirectory(context.globalStorageUri);
  await vscode.workspace.fs.writeFile(tempUri, Buffer.from(JSON.stringify(data), 'utf8'));
  await vscode.workspace.fs.rename(tempUri, indexUri, { overwrite: true });
  loadedIndex = data;
}

async function loadIndex(context) {
  if (!loadedIndex) {
    try {
      const bytes = await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(context.globalStorageUri, INDEX_FILE)
      );
      loadedIndex = JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch {
      // Not downloaded yet, or unreadable: the next refresh replaces it.
      return { meta: undefined, files: [] };
    }
  }

  return loadedIndex;
}

function isSameRepository(meta, settings) {
  return (
    meta?.owner === settings.owner &&
    meta.repo === settings.repo &&
    meta.branch === settings.branch
  );
}

async function getIndex(context) {
  const index = await loadIndex(context);

  if (index.files.length && isSameRepository(index.meta, getSettings())) {
    return index.files;
  }

  return (await refreshIndex(context, { interactive: true })).files;
}

function makeSnippet(content, queryTerms) {
  const lines = content.split(/\r?\n/);
  const lowerTerms = queryTerms.map(term => term.toLowerCase());
  let bestLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lowerLine = lines[i].toLowerCase();
    if (lowerTerms.some(term => lowerLine.includes(term))) {
      bestLine = i;
      break;
    }
  }

  const snippet = lines[bestLine].trim().replace(/\s+/g, ' ');
  return {
    line: bestLine + 1,
    text: snippet.length > 140 ? `${snippet.slice(0, 137)}...` : snippet
  };
}

function scoreFile(file, queryTerms) {
  const fileName = file.name.toLowerCase();
  const filePath = file.path.toLowerCase();
  const content = file.content.toLowerCase();
  let score = 0;

  for (const term of queryTerms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const occurrences = content.match(new RegExp(escaped, 'g'))?.length || 0;

    if (fileName === term) score += 100;
    if (fileName.includes(term)) score += 40;
    if (filePath.includes(term)) score += 15;
    score += Math.min(occurrences, 20) * 3;
  }

  const allTermsPresent = queryTerms.every(term =>
    fileName.includes(term) || filePath.includes(term) || content.includes(term)
  );

  return allTermsPresent ? score + 25 : 0;
}

async function chooseLanguages(index) {
  const settings = getSettings();

  const available = [
    ...new Set(
      index
        .map(file => file.language)
        .filter(Boolean)
    )
  ].sort();

  const defaultSelectedLanguages =
    settings.searchLanguageFilter?.length > 0
      ? settings.searchLanguageFilter
      : available;

  const items = available.map(language => ({
    label: language,
    picked: defaultSelectedLanguages.includes(language)
  }));

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: 'Filter by language',
    title: 'Repo Search: Select languages'
  });

  if (!selected) {
    return undefined;
  }

  const selectedLanguages = selected.map(item => item.label);

  await vscode.workspace
    .getConfiguration('repoSearch')
    .update(
      'searchLanguageFilter',
      selectedLanguages,
      vscode.ConfigurationTarget.Global
    );

  return new Set(selectedLanguages);
}

async function openCopy(context, file) {
  const copiesUri = vscode.Uri.joinPath(context.globalStorageUri, 'copies');
  await vscode.workspace.fs.createDirectory(copiesUri);

  const parsed = path.parse(file.name);
  const safeBase = parsed.name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'template';
  const uniqueName = `${safeBase}-${Date.now()}${parsed.ext}`;
  const copyUri = vscode.Uri.joinPath(copiesUri, uniqueName);

  await vscode.workspace.fs.writeFile(copyUri, Buffer.from(file.content, 'utf8'));
  const document = await vscode.workspace.openTextDocument(copyUri);
  await vscode.window.showTextDocument(document, { preview: false });
}

async function cleanupCopies(context) {
  const copiesUri = vscode.Uri.joinPath(context.globalStorageUri, 'copies');
  await vscode.workspace.fs.createDirectory(copiesUri);
  const entries = await vscode.workspace.fs.readDirectory(copiesUri);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;

  for (const [name, type] of entries) {
    if (type !== vscode.FileType.File) continue;

    const uri = vscode.Uri.joinPath(copiesUri, name);
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type !== vscode.FileType.File || stat.mtime >= cutoff) continue;
    if (vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString())) continue;

    await vscode.workspace.fs.delete(uri);
  }
}

function searchFiles(files, query, languages, limit) {
  const queryTerms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);

  return files
    .filter(file => !languages.size || languages.has(file.language))
    .map(file => ({ file, score: scoreFile(file, queryTerms) }))
    .filter(result => result.score > 0)
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
    .slice(0, limit)
    .map(({ file }) => ({ file, snippet: makeSnippet(file.content, queryTerms) }));
}

async function searchLibrary(context) {
  try {
    const index = await getIndex(context);
    if (!index.length) {
      vscode.window.showWarningMessage('No supported code files were found in the configured repository.');
      return;
    }

    const languages = await chooseLanguages(index);
    if (!languages || languages.size === 0) return;

    const query = await vscode.window.showInputBox({
      title: 'Repo Search: Full-text search',
      prompt: 'Search filenames, paths, and file contents',
      placeHolder: 'e.g. age standardised rate'
    });
    if (!query?.trim()) return;

    const results = searchFiles(index, query, languages, getSettings().maximumResults)
      .map(({ file, snippet }) => ({
        label: `$(file-code) ${file.name}`,
        description: `${file.language} • ${file.path}`,
        detail: `Line ${snippet.line}: ${snippet.text || '(blank line)'}`,
        file
      }));

    if (!results.length) {
      vscode.window.showInformationMessage('No Repo Search files matched that search.');
      return;
    }

    const selected = await vscode.window.showQuickPick(results, {
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder: `${results.length} matching files`,
      title: 'Repo Search: Select a file to open as a copy'
    });

    if (selected) await openCopy(context, selected.file);
  } catch (error) {
    vscode.window.showErrorMessage(`Repo Search: ${error.message || error}`);
  }
}

function hasIndexConfigurationChanged(meta, settings) {
  if (!meta) {
    return true;
  }

  return (
    meta.owner !== settings.owner ||
    meta.repo !== settings.repo ||
    meta.branch !== settings.branch ||
    meta.repositoryPath !== settings.repositoryPath ||
    JSON.stringify(meta.indexLanguageFilter ?? []) !==
      JSON.stringify(settings.indexLanguageFilter) ||
    JSON.stringify(meta.ignore ?? []) !==
      JSON.stringify(settings.ignore)
  );
}

function isScheduledRefreshDue(meta, settings) {
  if (!meta?.refreshedAt || hasIndexConfigurationChanged(meta, settings)) {
    return true;
  }

  const refreshedAt = Date.parse(meta.refreshedAt);

  if (!Number.isFinite(refreshedAt)) {
    return true;
  }

  const refreshIntervalMs =
    settings.refreshSchedule * 24 * 60 * 60 * 1000;

  return Date.now() - refreshedAt >= refreshIntervalMs;
}

async function runAutomaticRefresh(context) {
  const settings = getSettings();
  const { meta } = await loadIndex(context);

  const shouldRefresh =
    settings.refreshOnStartup ||
    isScheduledRefreshDue(meta, settings);

  if (!shouldRefresh || !settings.owner || !settings.repo) {
    return;
  }

  await refreshIndex(context, { interactive: false });
}

async function getGitHubSession(interactive) {
  return vscode.authentication.getSession(
    'github',
    ['repo'],
    interactive
      ? { createIfNone: true }
      : { createIfNone: false, silent: true }
  );
}

async function getGitHubToken(interactive = true) {
  const session = await getGitHubSession(interactive);
  return session?.accessToken;
}

async function refreshIndex(context, { interactive }) {
  while (pendingRefresh) {
    const pending = pendingRefresh;
    const isReusable =
      !hasIndexConfigurationChanged(pending.settings, getSettings()) &&
      (pending.interactive || !interactive);

    if (isReusable) {
      return pending.promise;
    }

    await pending.promise.catch(() => {});
  }

  lastError = undefined;

  const settings = getSettings();
  const promise = rebuildIndex(context, { interactive })
    .catch(error => {
      lastError = error.message || String(error);
      throw error;
    })
    .finally(() => {
      pendingRefresh = undefined;
      void updateView(context);
    });

  pendingRefresh = { promise, settings, interactive };
  void updateView(context);
  return promise;
}

async function getViewState(context) {
  const settings = getSettings();
  const state = {
    type: 'files',
    files: [],
    message: '',
    language: vscode.window.activeTextEditor?.document.languageId
  };

  if (!settings.owner || !settings.repo) {
    return {
      ...state,
      message: 'Set a GitHub owner and repository to get started.',
      action: 'settings'
    };
  }

  const index = await loadIndex(context);

  if (isSameRepository(index.meta, settings)) {
    let message = '';

    if (lastError) {
      message = `${lastError} Using the last successfully downloaded version.`;
    } else if (pendingRefresh) {
      message = 'Refreshing…';
    } else if (!index.files.length) {
      message = 'No files were found in the configured repository.';
    }

    return {
      ...state,
      message,
      files: index.files.map(file => ({
        path: file.path,
        language: file.language,
        icon: iconFor(file)
      }))
    };
  }

  if (pendingRefresh) {
    return { ...state, message: 'Loading files…' };
  }

  if (!await getGitHubSession(false)) {
    return {
      ...state,
      message: 'Sign in to GitHub to see the repository files.',
      action: 'signIn'
    };
  }

  return { ...state, message: lastError || 'No files downloaded yet.' };
}

async function updateView(context) {
  if (!filesView) return;

  const version = ++viewVersion;

  try {
    const state = await getViewState(context);
    // A newer update supersedes this one.
    if (version !== viewVersion || !filesView) return;
    await filesView.webview.postMessage(state);
  } catch (error) {
    console.error('Could not update the Repo Search panel:', error);
  }
}

async function onViewMessage(context, webview, message) {
  if (message.command === 'ready') {
    await updateView(context);
  } else if (message.command === 'signIn') {
    await refreshIndex(context, { interactive: true });
  } else if (message.command === 'settings') {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'repoSearch.github'
    );
  } else if (message.command === 'search') {
    const index = await loadIndex(context);
    const results = searchFiles(
      index.files,
      message.query,
      new Set(message.languages),
      getSettings().maximumResults
    ).map(({ file, snippet }) => ({
      name: file.name,
      path: file.path,
      detail: `Line ${snippet.line}: ${snippet.text || '(blank line)'}`
    }));

    await webview.postMessage({ type: 'results', id: message.id, results });
  } else if (message.command === 'open') {
    const index = await loadIndex(context);
    const file = index.files.find(candidate => candidate.path === message.path);

    if (file) await openCopy(context, file);
  }
}

// Repository content is untrusted: the webview script only renders it with textContent.
function getViewHtml(cspSource, codiconsUri, setiFontUri) {
  const nonce = randomBytes(16).toString('base64');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; font-src ${cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${codiconsUri}">
  <style nonce="${nonce}">
    ${iconStyles(setiFontUri)}
    body { margin: 0; padding: 0; }
    [hidden] { display: none !important; }
    input, button {
      box-sizing: border-box;
      font: inherit;
    }
    button { cursor: pointer; border: none; }
    input[type="search"]:focus, button:focus-visible, summary:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: -1px;
    }
    /* The margin keeps the divider clear of the sides. */
    .search {
      margin: 0 12px;
      padding: 6px 0 8px;
      border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128, 128, 128, 0.35));
    }
    input[type="search"] {
      width: 100%;
      padding: 3px 6px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent);
      border-radius: 4px;
    }
    summary {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 22px;
      cursor: pointer;
      white-space: nowrap;
    }
    .codicon { flex: none; }
    details[open] > summary > .codicon-chevron-right { transform: rotate(90deg); }
    .label, .result span {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    #languages {
      margin: 6px 12px 0;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-widget-border, rgba(128, 128, 128, 0.35)));
      border-radius: 4px;
    }
    #languages > summary { padding: 0 4px; height: 24px; }
    #languages[open] > summary {
      border-bottom: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.35));
    }
    #languageOptions { max-height: 12em; overflow-y: auto; }
    #languageOptions label {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 22px;
      padding: 0 8px;
      cursor: pointer;
    }
    #languageOptions input {
      margin: 0;
      accent-color: var(--vscode-button-background);
    }
    #currentLanguage, #clearLanguages {
      display: block;
      padding: 2px 8px 4px;
      color: var(--vscode-textLink-foreground);
      background: transparent;
    }
    #message {
      margin: 6px 12px;
      color: var(--vscode-descriptionForeground);
    }
    #message:empty { display: none; }
    #action {
      display: block;
      width: calc(100% - 24px);
      margin: 6px 12px;
      padding: 4px 8px;
      border-radius: 4px;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
    }
    #action:hover { background: var(--vscode-button-hoverBackground); }
    ul { list-style: none; margin: 0; padding: 0; }
    #list {
      --indent: 12px;
      margin-top: 4px;
      color: var(--vscode-sideBar-foreground, var(--vscode-foreground));
    }
    li button {
      width: 100%;
      text-align: left;
      color: inherit;
      background: transparent;
    }
    /* Tree rows follow the Explorer: 22px tall with a 16px icon column. */
    #list summary, .file button {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 22px;
      padding: 0 12px 0 calc(8px + var(--depth, 0) * var(--indent));
      user-select: none;
    }
    #list summary:hover, #list button:hover, #languageOptions label:hover {
      color: var(--vscode-list-hoverForeground, inherit);
      background: var(--vscode-list-hoverBackground);
    }
    #list button.selected {
      color: var(--vscode-list-inactiveSelectionForeground, inherit);
      background: var(--vscode-list-inactiveSelectionBackground);
    }
    #list button.selected:focus {
      color: var(--vscode-list-activeSelectionForeground);
      background: var(--vscode-list-activeSelectionBackground);
    }
    /* Indent guides, shown while the pointer is over the tree. */
    #list details > ul { position: relative; }
    #list details > ul::before {
      content: "";
      position: absolute;
      top: 0;
      bottom: 0;
      left: calc(16px + var(--depth) * var(--indent));
      border-left: 1px solid transparent;
      pointer-events: none;
    }
    #list:hover details > ul::before {
      border-color: var(--vscode-tree-indentGuidesStroke);
    }
    #list button.selected:focus .codicon {
      color: var(--vscode-list-activeSelectionIconForeground, inherit);
    }
    /* Search results are cards, to set them apart from the file tree. */
    .result button {
      display: block;
      width: calc(100% - 24px);
      margin: 0 12px 6px;
      padding: 4px 8px;
      line-height: 22px;
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.35));
      border-radius: 4px;
    }
    .result span { display: block; }
    .name { font-weight: 600; }
    .meta, .detail {
      color: var(--vscode-descriptionForeground);
      line-height: 18px;
    }
  </style>
</head>
<body>
  <details id="languages">
    <summary>
      <span class="codicon codicon-chevron-right" aria-hidden="true"></span>
      <span id="languagesSummary" class="label">Languages: all</span>
    </summary>
    <div id="languageOptions"></div>
    <button id="currentLanguage">Current file language</button>
    <button id="clearLanguages">Show all languages</button>
  </details>
  <div class="search">
    <input id="search" type="search" placeholder="Search names, paths and contents" aria-label="Search files">
  </div>
  <p id="message" role="status"></p>
  <button id="action" hidden></button>
  <ul id="list"></ul>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const search = document.getElementById("search");
    const languagesSummary = document.getElementById("languagesSummary");
    const languageOptions = document.getElementById("languageOptions");
    const message = document.getElementById("message");
    const action = document.getElementById("action");
    const list = document.getElementById("list");

    const saved = vscode.getState() || {};
    const selected = new Set(saved.languages || []);
    let filter = saved.filter === "current" ? "current" : "selected";
    const expanded = new Set(saved.expanded || []);
    let activePath = saved.activePath;
    search.value = saved.search || "";

    let state = { message: "Loading files…", files: [] };
    let available = [];
    let results = null;
    let requestId = 0;
    let searchTimer;

    function save() {
      vscode.setState({
        search: search.value,
        languages: [...selected],
        filter,
        expanded: [...expanded],
        activePath
      });
    }

    function iconElement(classes) {
      const icon = document.createElement("span");
      icon.className = classes;
      icon.ariaHidden = "true";
      return icon;
    }

    // Saved languages that this repository doesn't have are ignored.
    function activeLanguages() {
      if (filter === "current") return state.language ? [state.language] : [];
      return available.filter((language) => selected.has(language));
    }

    function renderLanguages() {
      available = [...new Set(state.files.map((file) => file.language))].sort();
      languageOptions.replaceChildren(...available.map((language) => {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = filter !== "current" && selected.has(language);
        box.addEventListener("change", () => {
          filter = "selected";
          if (box.checked) selected.add(language);
          else selected.delete(language);
          onControlChange();
        });

        const label = document.createElement("label");
        label.append(box, " " + language);
        return label;
      }));
    }

    function fileButton(path, lines, icon) {
      const button = document.createElement("button");
      button.title = path;
      if (path === activePath) button.classList.add("selected");
      if (icon) button.append(iconElement("seti seti-" + icon));

      for (const [className, text] of lines) {
        const line = document.createElement("span");
        line.className = className;
        line.textContent = text;
        button.append(line);
      }

      button.addEventListener("click", () => {
        list.querySelector(".selected")?.classList.remove("selected");
        button.classList.add("selected");
        activePath = path;
        save();
        vscode.postMessage({ command: "open", path });
      });

      const item = document.createElement("li");
      item.append(button);
      return item;
    }

    function buildTree(files) {
      const root = { folders: new Map(), files: [] };

      for (const file of files) {
        const parts = file.path.split("/");
        const name = parts.pop();
        let node = root;

        for (const part of parts) {
          if (!node.folders.has(part)) {
            node.folders.set(part, { folders: new Map(), files: [] });
          }
          node = node.folders.get(part);
        }

        node.files.push({ name, path: file.path, icon: file.icon });
      }

      return root;
    }

    function treeItems(node, parentPath, depth) {
      const folders = [...node.folders]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, child]) => folderItem(name, child, parentPath + name + "/", depth));
      const files = node.files
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((file) => {
          const item = fileButton(file.path, [["label", file.name]], file.icon);
          item.className = "file";
          item.style.setProperty("--depth", depth);
          return item;
        });
      return [...folders, ...files];
    }

    function folderItem(name, node, path, depth) {
      // Like the Explorer, show a chain of single-folder directories as one row.
      while (!node.files.length && node.folders.size === 1) {
        const [[childName, child]] = node.folders;
        name += "/" + childName;
        path += childName + "/";
        node = child;
      }

      const details = document.createElement("details");
      const summary = document.createElement("summary");
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = name;
      summary.append(iconElement("codicon codicon-chevron-right"), label);
      summary.title = path;
      summary.style.setProperty("--depth", depth);
      const children = document.createElement("ul");
      children.style.setProperty("--depth", depth);
      details.append(summary, children);

      // Folder contents are only built once opened, to keep large repos quick.
      function fill() {
        if (!children.childElementCount) {
          children.append(...treeItems(node, path, depth + 1));
        }
      }

      if (expanded.has(path)) {
        details.open = true;
        fill();
      }

      details.addEventListener("toggle", () => {
        if (details.open) {
          expanded.add(path);
          fill();
        } else {
          expanded.delete(path);
        }
        save();
      });

      const item = document.createElement("li");
      item.append(details);
      return item;
    }

    function render() {
      const active = activeLanguages();
      const currentLabel = "Current file language: " + (state.language || "no file open");
      document.getElementById("currentLanguage").textContent = currentLabel;
      languagesSummary.textContent = filter === "current"
        ? currentLabel
        : "Languages: " + (active.length ? active.join(", ") : "all");

      const searching = Boolean(search.value.trim()) && state.files.length > 0;
      let status = state.message;

      if (!searching) {
        const visible = state.files.filter(
          (file) => !active.length || active.includes(file.language)
        );
        list.replaceChildren(...treeItems(buildTree(visible), "", 0));
      } else {
        list.replaceChildren(...(results || []).map((result) => {
          const item = fileButton(result.path, [
            ["name", result.name],
            ["meta", result.path],
            ["detail", result.detail]
          ]);
          item.className = "result";
          return item;
        }));
        if (!results) status = "Searching…";
        else if (!results.length) status = "No files matched that search.";
      }

      message.textContent = status || "";
      action.hidden = !state.action;
      action.textContent =
        state.action === "signIn" ? "Sign in to GitHub" : "Open Settings";
    }

    function requestSearch() {
      clearTimeout(searchTimer);
      // Invalidate any reply that is still on its way.
      const id = ++requestId;
      const query = search.value.trim();
      if (!query || !state.files.length) return;

      searchTimer = setTimeout(() => {
        vscode.postMessage({
          command: "search",
          id,
          query,
          languages: activeLanguages()
        });
      }, 200);
    }

    function onControlChange() {
      save();
      results = null;
      requestSearch();
      render();
    }

    search.addEventListener("input", onControlChange);
    document.getElementById("currentLanguage").addEventListener("click", () => {
      filter = "current";
      selected.clear();
      renderLanguages();
      onControlChange();
      document.getElementById("languages").open = false;
    });
    document.getElementById("clearLanguages").addEventListener("click", () => {
      filter = "selected";
      selected.clear();
      renderLanguages();
      onControlChange();
      document.getElementById("languages").open = false;
    });
    action.addEventListener("click", () => {
      vscode.postMessage({ command: state.action });
    });
    window.addEventListener("message", (event) => {
      if (event.data.type === "results") {
        if (event.data.id !== requestId) return;
        results = event.data.results;
      } else {
        state = event.data;
        renderLanguages();
        results = null;
        requestSearch();
      }
      render();
    });

    render();
    vscode.postMessage({ command: "ready" });
  </script>
</body>
</html>`;
}

function activate(context) {
  console.log('Repo Search is now active.');

  for (const key of LEGACY_STATE_KEYS) {
    void context.globalState.update(key, undefined);
  }

  async function reportErrors(action) {
    try {
      await action();
    } catch (error) {
      console.error('Repo Search failed:', error);
      vscode.window.showErrorMessage(`Repo Search: ${error.message || error}`);
    }
  }

  function refreshInBackground() {
    void runAutomaticRefresh(context).catch(error => {
      console.error('Automatic Repo Search refresh failed:', error);
    });
  }

  const filesViewProvider = {
    resolveWebviewView(webviewView) {
      filesView = webviewView;
      const codicons = vscode.Uri.joinPath(
        context.extensionUri,
        'node_modules', '@vscode', 'codicons', 'dist'
      );
      const seti = vscode.Uri.joinPath(context.extensionUri, 'media', 'seti');
      webviewView.webview.options = {
        enableScripts: true,
        localResourceRoots: [codicons, seti]
      };
      webviewView.webview.onDidReceiveMessage(message =>
        void reportErrors(() =>
          onViewMessage(context, webviewView.webview, message)
        )
      );
      webviewView.onDidDispose(() => {
        filesView = undefined;
      });
      webviewView.webview.html = getViewHtml(
        webviewView.webview.cspSource,
        webviewView.webview.asWebviewUri(
          vscode.Uri.joinPath(codicons, 'codicon.css')
        ),
        webviewView.webview.asWebviewUri(
          vscode.Uri.joinPath(seti, 'seti.woff')
        )
      );
    }
  };

  let settingsTimer;

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'repoSearch.filesView',
      filesViewProvider
    ),
    vscode.commands.registerCommand(
      'repoSearch.search',
      () => searchLibrary(context)
    ),
    vscode.commands.registerCommand('repoSearch.openSettings', () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        `@ext:${context.extension.id}`
      )
    ),
    vscode.commands.registerCommand('repoSearch.refresh', () =>
      reportErrors(async () => {
        await refreshIndex(context, { interactive: true });
        vscode.window.showInformationMessage(
          'Repo Search index is up to date.'
        );
      })
    ),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('repoSearch')) return;

      // Wait for typing in Settings to finish before downloading.
      clearTimeout(settingsTimer);
      settingsTimer = setTimeout(async () => {
        const { meta } = await loadIndex(context);
        if (!hasIndexConfigurationChanged(meta, getSettings())) return;

        lastError = undefined;
        refreshInBackground();
        void updateView(context);
      }, 2000);
    }),
    vscode.window.onDidChangeActiveTextEditor(() => void updateView(context)),
    vscode.workspace.onDidOpenTextDocument(() => void updateView(context)),
    vscode.authentication.onDidChangeSessions(event => {
      if (event.provider.id !== 'github') return;

      refreshInBackground();
      void updateView(context);
    }),
    { dispose: () => clearTimeout(settingsTimer) }
  );

  // Do not block extension activation while checking or refreshing.
  void reportErrors(() => cleanupCopies(context));
  refreshInBackground();
}

function deactivate() {}

module.exports = { activate, deactivate };
