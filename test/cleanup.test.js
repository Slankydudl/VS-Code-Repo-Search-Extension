const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
const cleanupSource = source.slice(source.indexOf("async function cleanupCopies("), source.indexOf("\nfunction searchFiles("));
const day = 24 * 60 * 60 * 1000;

function setup(entries, stats, open = []) {
  const deleted = [];
  const directories = [];
  const uri = (value) => ({ value, toString() { return this.value; } });
  const vscode = {
    Uri: { joinPath: (base, name) => uri(`${base.value}/${name}`) },
    FileType: { File: 1, Directory: 2 },
    workspace: {
      textDocuments: open.map(name => ({ uri: uri(`/storage/copies/${name}`) })),
      fs: {
        createDirectory: async (target) => { directories.push(target.value); },
        readDirectory: async () => entries,
        stat: async (target) => stats[path.posix.basename(target.value)],
        delete: async (target) => { deleted.push(target.value); }
      }
    }
  };
  const cleanup = vm.runInNewContext(`${cleanupSource}\ncleanupCopies`, {
    vscode, Date: { now: () => 10 * day }
  });
  return { cleanup, context: { globalStorageUri: uri("/storage") }, deleted, directories, vscode };
}

test("startup cleanup deletes only closed files older than one day", async () => {
  const fixture = setup(
    [["old", 1], ["open", 1], ["recent", 1], ["boundary", 1], ["folder", 2], ["changed-type", 1]],
    {
      old: { type: 1, mtime: 9 * day - 1 },
      open: { type: 1, mtime: 0 },
      recent: { type: 1, mtime: 10 * day },
      boundary: { type: 1, mtime: 9 * day },
      "changed-type": { type: 2, mtime: 0 }
    },
    ["open"]
  );
  await fixture.cleanup(fixture.context);
  assert.deepEqual(fixture.directories, ["/storage/copies"]);
  assert.deepEqual(fixture.deleted, ["/storage/copies/old"]);
});

test("startup cleanup surfaces filesystem errors", async () => {
  const fixture = setup([], {});
  fixture.vscode.workspace.fs.readDirectory = async () => { throw new Error("permission denied"); };
  await assert.rejects(fixture.cleanup(fixture.context), /permission denied/);
});
