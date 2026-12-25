// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MockScript } from "../src/models/mock.js";
import { CheckpointStore } from "../src/workspace/checkpoints.js";
import { SnapshotStore } from "../src/workspace/snapshots.js";
import { makeAgent, tempProject } from "./helpers.js";

const WIN = process.platform === "win32";

const UPDATE_APP: MockScript = [
  { toolCalls: [{ name: "read_file", input: { path: "app.txt" } }] },
  {
    toolCalls: [
      { name: "edit_file", input: { path: "app.txt", old_string: "v1", new_string: "v2" } },
      // Simulates a formatter/codegen/package manager writing files behind the agent's back.
      { name: "run_command", input: { command: "echo generated > gen.txt && rm old.txt" } },
    ],
  },
  { text: "Done." },
];

const edit = (path: string, old_string: string, new_string: string) => ({ name: "edit_file", input: { path, old_string, new_string } });
const read = (path: string) => ({ name: "read_file", input: { path } });
const sh = (command: string) => ({ name: "run_command", input: { command } });

function withSnapshots(root: string, script: MockScript = UPDATE_APP) {
  const { agent, services, ui } = makeAgent({ root, script, mode: "autonomous" });
  const home = mkdtempSync(join(tmpdir(), "mendit-snaps-"));
  const snapDir = join(home, "repo");
  const cpDir = join(home, "cp");
  services.checkpoints = new CheckpointStore(cpDir, new SnapshotStore(root, snapDir));
  return { agent, services, ui, snapDir, cpDir };
}

const signal = () => new AbortController().signal;
const text = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });

describe("project snapshots", () => {
  it("records shell-command changes in the turn summary and undoes them", async () => {
    const root = tempProject({ "app.txt": "v1\n", "old.txt": "legacy\n" });
    const { agent, services } = withSnapshots(root);
    const r = await agent.runTurn("update the app", signal());
    expect(r.changedFiles.map((f) => `${f.kind}:${f.rel}`).sort()).toEqual(["command:gen.txt", "command:old.txt", "modified:app.txt"]);

    const undo = await services.checkpoints.undoLast();
    expect(undo?.conflicts).toEqual([]);
    expect(readFileSync(join(root, "app.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(root, "gen.txt"))).toBe(false);
    expect(readFileSync(join(root, "old.txt"), "utf8")).toBe("legacy\n");
  });

  it("never touches files the user changed that the turn didn't", async () => {
    const root = tempProject({ "app.txt": "v1\n", "old.txt": "legacy\n", "notes.md": "mine\n" });
    const { agent, services } = withSnapshots(root);
    await agent.runTurn("update the app", signal());
    writeFileSync(join(root, "notes.md"), "my later edit\n");
    const undo = await services.checkpoints.undoLast();
    expect(undo?.conflicts).toEqual([]);
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("my later edit\n");
    expect(readFileSync(join(root, "app.txt"), "utf8")).toBe("v1\n");
  });

  it("reports conflicts when the user edited the same files, and restores on force", async () => {
    const root = tempProject({ "app.txt": "v1\n", "old.txt": "legacy\n" });
    const { agent, services } = withSnapshots(root);
    await agent.runTurn("update the app", signal());
    writeFileSync(join(root, "app.txt"), "v2 plus my tweak\n");
    const first = await services.checkpoints.undoLast();
    expect(first?.conflicts).toEqual(["app.txt"]);
    expect(readFileSync(join(root, "app.txt"), "utf8")).toBe("v2 plus my tweak\n");
    const forced = await services.checkpoints.undoLast(true);
    expect(forced?.restored).toContain("app.txt");
    expect(readFileSync(join(root, "app.txt"), "utf8")).toBe("v1\n");
  });

  it("shows a session diff without git in the project", async () => {
    const root = tempProject({ "app.txt": "v1\n", "old.txt": "legacy\n" });
    const { agent, services } = withSnapshots(root);
    await agent.runTurn("update the app", signal());
    const diff = await services.checkpoints.sessionDiff();
    expect(diff).toContain("-v1");
    expect(diff).toContain("+v2");
    expect(diff).toContain("gen.txt");
  });
});

describe("undo never loses the user's work", () => {
  it("keeps files that were only ignored before the turn, when the turn stops ignoring them", async () => {
    const root = tempProject({ ".gitignore": "data/\n", "data/db.json": "precious\n", "app.txt": "v1\n" });
    const { agent, services } = withSnapshots(root, [{ toolCalls: [sh("rm .gitignore && echo v2 > app.txt")] }, { text: "Done." }]);
    await agent.runTurn("stop ignoring data", signal());
    const undo = await services.checkpoints.undoLast();
    expect(existsSync(join(root, "data/db.json"))).toBe(true);
    expect(undo?.deleted).toEqual([]);
    expect(text(root, ".gitignore")).toBe("data/\n");
    expect(text(root, "app.txt")).toBe("v1\n");
  });

  it("never deletes a previously ignored file, even if the turn also changed it", async () => {
    const root = tempProject({ ".gitignore": "data/\n", "data/db.json": "precious\n", "app.txt": "v1\n" });
    const { agent, services } = withSnapshots(root, [{ toolCalls: [sh("echo '*.log' > .gitignore && echo migrated > data/db.json && echo x > new.txt")] }, { text: "Done." }]);
    await agent.runTurn("track and migrate the data", signal());
    const undo = await services.checkpoints.undoLast();
    expect(text(root, "data/db.json")).toBe("migrated\n");
    expect(undo?.kept?.map((k) => k.path)).toEqual(["data/db.json"]);
    expect(text(root, ".gitignore")).toBe("data/\n");
    expect(existsSync(join(root, "new.txt"))).toBe(false);
  });

  it("leaves a file alone that the user edited while the turn was running", async () => {
    const root = tempProject({ "app.txt": "v1\n", "notes.md": "mine\n" });
    const { agent, services } = withSnapshots(root, [
      { toolCalls: [read("app.txt")] },
      { toolCalls: [edit("app.txt", "v1", "v2")] },
      () => {
        writeFileSync(join(root, "notes.md"), "mine, edited while Mendit was thinking\n");
        return { text: "Done." };
      },
    ]);
    const turn = await agent.runTurn("update the app", signal());
    expect(turn.changedFiles.map((f) => f.rel)).toEqual(["app.txt"]);
    const undo = await services.checkpoints.undoLast();
    expect(text(root, "notes.md")).toBe("mine, edited while Mendit was thinking\n");
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(undo?.restored).toEqual(["app.txt"]);
  });

  it("tells the user's edits apart from a command's in the same turn", async () => {
    const root = tempProject({ "app.txt": "v1\n", "notes.md": "mine\n" });
    const { agent, services } = withSnapshots(root, [
      { toolCalls: [sh("echo generated > gen.txt")] },
      () => {
        writeFileSync(join(root, "notes.md"), "mine, edited later\n");
        // Half a second after the command, without having to wait for it here.
        utimesSync(join(root, "notes.md"), new Date(), new Date(Date.now() + 500));
        return { text: "Done.", delayMs: 600 };
      },
    ]);
    await agent.runTurn("generate the file", signal());
    const undo = await services.checkpoints.undoLast();
    expect(existsSync(join(root, "gen.txt"))).toBe(false);
    expect(text(root, "notes.md")).toBe("mine, edited later\n");
    expect(undo?.deleted).toEqual(["gen.txt"]);
    expect(undo?.kept?.map((k) => k.path)).toEqual(["notes.md"]);
  });

  it("asks before discarding an edit the user made to the same file during the turn", async () => {
    const root = tempProject({ "app.txt": "v1\nother\n" });
    const { agent, services } = withSnapshots(root, [
      { toolCalls: [read("app.txt")] },
      { toolCalls: [edit("app.txt", "v1", "v2")] },
      () => {
        writeFileSync(join(root, "app.txt"), "v2\nother, and a line of mine\n");
        return { text: "Done." };
      },
    ]);
    await agent.runTurn("update the app", signal());
    const undo = await services.checkpoints.undoLast();
    expect(undo?.conflicts).toEqual(["app.txt"]);
    expect(text(root, "app.txt")).toBe("v2\nother, and a line of mine\n");
  });

  for (const mode of ["with snapshots", "without git"] as const) {
    it(`asks before discarding edits made between two turns (${mode})`, async () => {
      const root = tempProject({ "app.txt": "v1\n", "other.txt": "one\n" });
      const { agent, services, cpDir } = withSnapshots(root, [
        { toolCalls: [read("app.txt"), read("other.txt")] },
        { toolCalls: [edit("app.txt", "v1", "v2")] },
        { text: "Done." },
        { toolCalls: [read("app.txt")] },
        { toolCalls: [edit("app.txt", "v2", "v3"), edit("other.txt", "one", "two")] },
        { text: "Done." },
      ]);
      if (mode === "without git") services.checkpoints = new CheckpointStore(cpDir);
      await agent.runTurn("first", signal());
      writeFileSync(join(root, "app.txt"), "v2\nmy own line\n");
      await agent.runTurn("second", signal());
      expect(text(root, "app.txt")).toBe("v3\nmy own line\n");

      const all = await services.checkpoints.restore(1);
      expect(all.conflicts).toEqual(["app.txt"]);
      expect(text(root, "app.txt")).toBe("v3\nmy own line\n");
      // Undoing only the second turn is fine: the user's line was there before it.
      const last = await services.checkpoints.undoLast();
      expect(last?.conflicts).toEqual([]);
      expect(text(root, "app.txt")).toBe("v2\nmy own line\n");
    });
  }

  it("keeps what the user wrote before the first undone turn that touched the file", async () => {
    const root = tempProject({ "app.txt": "v1\n", "notes.md": "a\n" });
    const { agent, services } = withSnapshots(root, [
      { toolCalls: [read("app.txt")] },
      { toolCalls: [edit("app.txt", "v1", "v2")] },
      { text: "Done." },
      { toolCalls: [read("notes.md")] },
      { toolCalls: [edit("notes.md", "a", "b")] },
      { text: "Done." },
    ]);
    await agent.runTurn("first", signal());
    writeFileSync(join(root, "notes.md"), "a\nmy own line\n");
    await agent.runTurn("second", signal());
    const all = await services.checkpoints.restore(1);
    expect(all.conflicts).toEqual([]);
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(text(root, "notes.md")).toBe("a\nmy own line\n");
  });

  it("does not treat a file name as a pattern", async () => {
    const root = tempProject({ "[ab].txt": "v1\n", "a.txt": "one\n" });
    const { agent, services } = withSnapshots(root, [{ toolCalls: [sh('echo v2 > "[ab].txt"')] }, { text: "Done." }]);
    await agent.runTurn("update", signal());
    writeFileSync(join(root, "a.txt"), "my later edit\n");
    await services.checkpoints.undoLast();
    expect(text(root, "[ab].txt")).toBe("v1\n");
    expect(text(root, "a.txt")).toBe("my later edit\n");
  });
});

describe("undo restores what the turn changed", () => {
  it("covers files the snapshot leaves out (ignored files, other directories)", async () => {
    const root = tempProject({ ".gitignore": "local.json\nout/\n", "local.json": '{"a": 1}\n', "app.txt": "v1\n" });
    const extra = tempProject({ "lib.txt": "one\n" });
    const { agent, services } = withSnapshots(root, [
      { toolCalls: [read("local.json"), read("app.txt"), read(join(extra, "lib.txt"))] },
      {
        toolCalls: [
          edit("local.json", "1", "2"),
          edit("app.txt", "v1", "v2"),
          edit(join(extra, "lib.txt"), "one", "two"),
          { name: "write_file", input: { path: "out/report.txt", content: "new\n" } },
        ],
      },
      { text: "Done." },
    ]);
    services.ws.extra.push(extra);
    await agent.runTurn("change the settings", signal());
    expect(text(root, "local.json")).toBe('{"a": 2}\n');
    const undo = await services.checkpoints.undoLast();
    expect(undo?.conflicts).toEqual([]);
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(text(root, "local.json")).toBe('{"a": 1}\n');
    expect(text(extra, "lib.txt")).toBe("one\n");
    expect(existsSync(join(root, "out/report.txt"))).toBe(false);
  });

  it("restores the exact bytes whatever the project's .gitattributes say", async () => {
    const root = tempProject({ ".gitattributes": "* text=auto\n*.id ident\n", "unix.txt": "a\nb\n", "win.txt": "a\r\nb\r\n", "x.id": "$Id$\n" });
    const { agent, services } = withSnapshots(root, [{ toolCalls: [sh("echo changed > unix.txt; echo changed > win.txt; echo changed > x.id")] }, { text: "Done." }]);
    await agent.runTurn("change", signal());
    await services.checkpoints.undoLast();
    expect(text(root, "unix.txt")).toBe("a\nb\n");
    expect(text(root, "win.txt")).toBe("a\r\nb\r\n");
    expect(text(root, "x.id")).toBe("$Id$\n");
  });

  it("removes folders the turn created, but not ones that were there before", async () => {
    const root = tempProject({ "app.txt": "v1\n" });
    mkdirSync(join(root, "uploads"));
    const { agent, services } = withSnapshots(root, [
      {
        toolCalls: [
          { name: "write_file", input: { path: "pkg/deep/new.txt", content: "x\n" } },
          sh("mkdir -p gen/sub && echo x > gen/sub/a.txt && echo x > uploads/b.txt"),
        ],
      },
      { text: "Done." },
    ]);
    await agent.runTurn("scaffold", signal());
    await services.checkpoints.undoLast();
    expect(readdirSync(root).sort()).toEqual(["app.txt", "uploads"]);
    expect(readdirSync(join(root, "uploads"))).toEqual([]);
  });

  it("falls back to the saved originals when the snapshot repository is gone", async () => {
    const root = tempProject({ "app.txt": "v1\n", "old.txt": "legacy\n" });
    const { agent, cpDir, snapDir } = withSnapshots(root);
    await agent.runTurn("update the app", signal());
    rmSync(snapDir, { recursive: true, force: true });
    const later = new CheckpointStore(cpDir, new SnapshotStore(root, snapDir));
    const undo = await later.undoLast();
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(undo?.restored).toEqual(["app.txt"]);
    // The command's changes can't be restored any more; that has to be said.
    expect(undo?.kept?.map((k) => k.path).sort()).toEqual(["gen.txt", "old.txt"]);
  });

  it("does not call a nested repository removed when it is still there", async () => {
    const root = tempProject({ "app.txt": "v1\n" });
    const { agent, services } = withSnapshots(root, [
      { toolCalls: [sh("echo v2 > app.txt && git init -q vendor && cd vendor && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m x")] },
      { text: "Done." },
    ]);
    await agent.runTurn("vendor it", signal());
    const undo = await services.checkpoints.undoLast();
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(existsSync(join(root, "vendor/.git"))).toBe(true);
    expect(undo?.deleted).toEqual([]);
    expect(undo?.kept?.map((k) => k.path)).toEqual(["vendor"]);
  });

  it.runIf(WIN)("says so when another program holds a file, and can be run again", async () => {
    const root = tempProject({ "app.txt": "v1\n", "old.txt": "legacy\n" });
    const { agent, services } = withSnapshots(root);
    await agent.runTurn("update the app", signal());
    const locks = ["gen.txt", "app.txt"].map((f) => openSync(join(root, f), constants.O_RDWR | 0x10000000)); // UV_FS_O_EXLOCK
    try {
      await expect(services.checkpoints.undoLast()).rejects.toThrow(/Could not restore .*(gen\.txt.*app\.txt|app\.txt.*gen\.txt).*undo again/);
    } finally {
      locks.forEach(closeSync);
    }
    expect(text(root, "old.txt")).toBe("legacy\n");
    const again = await services.checkpoints.undoLast();
    expect(again?.conflicts).toEqual([]);
    expect(existsSync(join(root, "gen.txt"))).toBe(false);
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(text(root, "old.txt")).toBe("legacy\n");
  });
});

describe("snapshots keep working", () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => cleanup.splice(0).forEach((f) => f()));

  const store = (root: string, dir = join(mkdtempSync(join(tmpdir(), "mendit-snaps-")), "repo")) => ({ snaps: new SnapshotStore(root, dir), dir });

  it("with a file that can't be read", async () => {
    const root = tempProject({ "app.txt": "v1\n", "locked.db": "one\n" });
    const locked = join(root, "locked.db");
    if (WIN) {
      const fd = openSync(locked, constants.O_RDWR | 0x10000000); // UV_FS_O_EXLOCK
      cleanup.push(() => closeSync(fd));
    } else {
      chmodSync(locked, 0);
      cleanup.push(() => chmodSync(locked, 0o644));
    }
    expect(await store(root).snaps.track()).toMatch(/^[0-9a-f]{40,}$/);
  });

  it("never deletes a file that was unreadable when the turn began", async () => {
    const root = tempProject({ "app.txt": "v1\n", "locked.db": "precious\n" });
    const nested = join(root, "sub");
    mkdirSync(nested);
    writeFileSync(join(nested, "work.txt"), "precious\n");
    git(nested, "init", "-q");
    // A repository without commits can't be added; the turn then makes it an ordinary folder.
    const { agent, services } = withSnapshots(root, [{ toolCalls: [sh("rm -rf sub/.git && echo v2 > app.txt")] }, { text: "Done." }]);
    await agent.runTurn("merge the folder", signal());
    await services.checkpoints.undoLast();
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(text(root, "sub/work.txt")).toBe("precious\n");
  });

  it("after a killed git left its lock behind", async () => {
    const root = tempProject({ "app.txt": "v1\n" });
    const { snaps, dir } = store(root);
    expect(await snaps.track()).toBeTruthy();
    writeFileSync(join(dir, "index.lock"), "");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(join(dir, "index.lock"), old, old);
    writeFileSync(join(root, "app.txt"), "v2\n");
    expect(await snaps.track()).toBeTruthy();
  });

  it("when two sessions snapshot the same project at once", async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}.txt`, `${i}\n`]));
    const root = tempProject(files);
    const { snaps, dir } = store(root);
    const other = new SnapshotStore(root, dir);
    const trees = await Promise.all([snaps.track(), other.track(), snaps.track(), other.track(), snaps.track()]);
    expect(trees.every(Boolean)).toBe(true);
    expect(new Set(trees).size).toBe(1);
  });

  it("without growing forever", async () => {
    // Git estimates the number of loose objects from one folder, so these must all land in it.
    const id = (content: string) => createHash("sha1").update(`blob ${content.length}\0${content}`).digest("hex");
    const contents = Array.from({ length: 5000 }, (_, i) => `${i}\n`).filter((c) => id(c).startsWith("17"));
    const root = tempProject(Object.fromEntries(contents.map((c, i) => [`f${i}.txt`, c])));
    const { snaps, dir } = store(root);
    await snaps.track();
    execFileSync("git", ["--git-dir", dir, "config", "gc.auto", "1"]);
    await new SnapshotStore(root, dir).track(); // the next session
    await expect.poll(() => readdirSync(join(dir, "objects", "pack")).some((f) => f.endsWith(".pack")), { timeout: 10_000 }).toBe(true);
  }, 20_000);

  it("without ever writing to the user's own index", async () => {
    const root = tempProject({ "app.txt": "v1\n", "staged.txt": "staged\n" });
    git(root, "init", "-q");
    git(root, "add", "staged.txt");
    const index = join(root, ".git", "index");
    const before = readFileSync(index);
    // Set by git when Mendit runs inside a hook or `git rebase --exec`.
    process.env.GIT_INDEX_FILE = index;
    cleanup.push(() => delete process.env.GIT_INDEX_FILE);
    expect(await store(root).snaps.track()).toBeTruthy();
    expect(readFileSync(index).equals(before)).toBe(true);
  });

  it("without copying credential files", async () => {
    const secrets = ["cert.p12", "cert.pfx", "store.jks", "app.keystore", ".netrc", ".git-credentials", "id_ecdsa", ".ssh/config", ".aws/credentials", ".env.local", "server.pem"];
    const root = tempProject({ "app.txt": "v1\n", ".env.example": "KEY=\n", ...Object.fromEntries(secrets.map((s) => [s, "secret\n"])) });
    const { snaps, dir } = store(root);
    const tree = (await snaps.track())!;
    const listed = execFileSync("git", ["--git-dir", dir, "ls-tree", "-r", "--name-only", tree], { encoding: "utf8" }).trim().split("\n");
    expect(listed.sort()).toEqual([".env.example", "app.txt"]);
  });

  it("without running the user's git hooks", async () => {
    const root = tempProject({ "app.txt": "v1\n" });
    const hooks = mkdtempSync(join(tmpdir(), "mendit-hooks-"));
    writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\necho ran > "${hooks.replace(/\\/g, "/")}/ran"\n`, { mode: 0o755 });
    const home = mkdtempSync(join(tmpdir(), "mendit-home-"));
    writeFileSync(join(home, ".gitconfig"), `[core]\n\thooksPath = ${hooks.replace(/\\/g, "/")}\n`);
    const saved = process.env.HOME;
    process.env.HOME = home;
    cleanup.push(() => (saved === undefined ? delete process.env.HOME : (process.env.HOME = saved)));
    const { agent, services } = withSnapshots(root, [{ toolCalls: [sh("echo v2 > app.txt")] }, { text: "Done." }]);
    await agent.runTurn("change", signal());
    await services.checkpoints.undoLast();
    expect(text(root, "app.txt")).toBe("v1\n");
    expect(existsSync(join(hooks, "ran"))).toBe(false);
  });
});
