const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { fileIcon, iconStyles } = require("../seti");

const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");

test("file icons follow Seti's precedence and light colours", () => {
  // A file name beats an extension, which beats the language.
  assert.equal(fileIcon("docs/README.md", "markdown"), "_info");
  assert.equal(fileIcon("style.css.map", "json"), "_css");
  assert.equal(fileIcon("src/main.py", "python"), "_python");
  assert.equal(fileIcon("data.unknown", "constructor"), "_default");

  const css = iconStyles("font.woff");
  assert.match(css, /\n\.seti-_python::before \{ content: "\\E07B"; color: #519aba; \}/);
  assert.match(css, /\.vscode-light[^\n]* \.seti-_python::before \{ color: #498ba7; \}/);
});

test("sidebar language choices filter the tree and searches", () => {
  const htmlFunction = source.slice(source.indexOf("function getViewHtml("), source.indexOf("\nfunction activate(context)"));
  const html = vm.runInNewContext(htmlFunction + "\ngetViewHtml()", { randomBytes, iconStyles });

  class Element {
    constructor() {
      this.children = [];
      this.handlers = {};
      this.value = "";
      this.style = { setProperty() {} };
    }
    addEventListener(type, handler) { this.handlers[type] = handler; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    trigger(type) { this.handlers[type](); }
  }
  const elements = Object.fromEntries(
    ["languages", "languagesSummary", "languageOptions", "currentLanguage", "clearLanguages",
      "search", "message", "action", "list"].map((id) => [id, new Element()])
  );
  const window = new Element();
  const posted = [];
  let saved;
  let timer;
  const vscode = {
    getState: () => saved,
    setState: (value) => { saved = value; },
    postMessage: (value) => posted.push(value)
  };
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, {
    document: { getElementById: (id) => elements[id], createElement: () => new Element() },
    window, acquireVsCodeApi: () => vscode,
    setTimeout: (callback) => { timer = callback; return 1; },
    clearTimeout: () => { timer = undefined; }
  });
  const update = (language) => window.handlers.message({ data: {
    type: "files", language, files: [
      { path: "a.py", language: "python", icon: "_python" },
      { path: "b.sql", language: "sql", icon: "_db" }
    ]
  } });
  const names = () => elements.list.children.map((item) => item.children[0].children.at(-1).textContent);

  update("python");
  assert.deepEqual(names(), ["a.py", "b.sql"]);
  assert.equal(elements.list.children[0].children[0].children[0].className, "seti seti-_python");
  const sql = elements.languageOptions.children[1].children[0];
  sql.checked = true;
  sql.trigger("change");
  assert.deepEqual(names(), ["b.sql"]);
  const python = elements.languageOptions.children[0].children[0];
  python.checked = true;
  python.trigger("change");
  assert.deepEqual(names(), ["a.py", "b.sql"]);
  elements.languages.open = true;
  elements.clearLanguages.trigger("click");
  assert.equal(elements.languages.open, false);
  assert.deepEqual(names(), ["a.py", "b.sql"]);
  elements.currentLanguage.trigger("click");
  assert.deepEqual(names(), ["a.py"]);
  update("sql");
  assert.deepEqual(names(), ["b.sql"]);
  update("javascript");
  assert.deepEqual(names(), []);
  update(undefined);
  assert.deepEqual(names(), ["a.py", "b.sql"]);

  elements.search.value = "query";
  elements.search.trigger("input");
  update("sql");
  timer();
  assert.deepEqual(Array.from(posted.at(-1).languages), ["sql"]);
  assert.equal(saved.filter, "current");

  // A chain of single folders shares one row.
  elements.search.value = "";
  window.handlers.message({ data: {
    type: "files", files: [{ path: "src/examples/a.py", language: "python" }]
  } });
  const summary = elements.list.children[0].children[0].children[0];
  assert.equal(summary.children.at(-1).textContent, "src/examples");
  assert.equal(summary.title, "src/examples/");
});

test("view state tracks the active editor language", async () => {
  const getViewState = source.slice(source.indexOf("async function getViewState(context)"), source.indexOf("\nasync function updateView(context)"));
  const vscode = { window: { activeTextEditor: { document: { languageId: "python" } } } };
  const context = {
    vscode,
    getSettings: () => ({ owner: "owner", repo: "repo" }),
    loadIndex: async () => ({ meta: {}, files: [{ path: "a.py", language: "python" }] }),
    isSameRepository: () => true,
    iconFor: (file) => fileIcon(file.path, file.language),
    lastError: undefined,
    pendingRefresh: undefined
  };
  const getState = vm.runInNewContext(getViewState + "\ngetViewState", context);
  assert.equal((await getState({})).files[0].icon, "_python");
  assert.equal((await getState({})).language, "python");
  vscode.window.activeTextEditor.document.languageId = "sql";
  assert.equal((await getState({})).language, "sql");
  vscode.window.activeTextEditor = undefined;
  assert.equal((await getState({})).language, undefined);
});

test("editor and language-mode changes refresh the view", () => {
  const activate = source.slice(source.indexOf("function activate(context)"), source.indexOf("\nfunction deactivate()"));
  const handlers = {};
  const disposable = { dispose() {} };
  let updates = 0;
  let cleanups = 0;
  const vscode = {
    window: {
      registerWebviewViewProvider: () => disposable,
      onDidChangeActiveTextEditor: (handler) => { handlers.editor = handler; return disposable; }
    },
    workspace: {
      onDidChangeConfiguration: () => disposable,
      onDidOpenTextDocument: (handler) => { handlers.document = handler; return disposable; }
    },
    commands: { registerCommand: () => disposable },
    authentication: { onDidChangeSessions: () => disposable }
  };
  const run = vm.runInNewContext(activate + "\nactivate", {
    vscode, console, LEGACY_STATE_KEYS: [], setTimeout, clearTimeout,
    runAutomaticRefresh: async () => {},
    cleanupCopies: async () => { cleanups++; },
    updateView: async () => { updates++; }
  });
  run({ subscriptions: [], globalState: { update() {} } });
  assert.equal(cleanups, 1);
  handlers.editor();
  handlers.document();
  assert.equal(updates, 2);
});
