// Use two local bare remotes and a fresh checkout for each job. Only fixture code runs in the validator.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareSync, publishSync } from "../scripts/sync-upstream.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const pocket = resolve(repo, process.env.POCKET_DIR ?? "pi-pocket");
const template = JSON.parse(
    readFileSync(join(repo, "test/fixtures/entries/acme-clock.json"), "utf8"),
) as Entry;
const moduleText = readFileSync(join(repo, "test/fixtures/acme-clock/acme-clock.ts"), "utf8");

type Entry = {
    name: string;
    title: string;
    version: string;
    author: { name: string; github?: string };
    source: { commit: string };
    files: { name: string; size: number; sha256: string }[];
    declares: { extensions: string[]; tools: string[]; readOnlyTools: string[] };
    revoked?: { commit: string; reason: string }[];
};
const main = "refs/heads/main";

function run(dir: string, command: string, ...args: string[]) {
    return spawnSync(command, args, { cwd: dir, encoding: "utf8" });
}

function checked(result: ReturnType<typeof run>): string {
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim();
}

function git(dir: string, ...args: string[]): string {
    return checked(run(dir, "git", ...args));
}

function head(dir: string): string {
    return git(dir, "rev-parse", main);
}

function writeEntry(dir: string, entry: Entry) {
    writeFileSync(
        join(dir, "entries", `${entry.name}.json`),
        `${JSON.stringify(entry, null, 4)}\n`,
    );
}

function commit(dir: string, message: string) {
    git(dir, "add", "-A");
    git(
        dir,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit",
        "-qm",
        message,
    );
    return git(dir, "rev-parse", "HEAD");
}

function buildIndex(dir: string) {
    checked(
        run(
            dir,
            process.execPath,
            join(repo, "scripts/build-index.ts"),
            "--entries",
            "entries",
            "--out",
            "index.json",
        ),
    );
}

function gallery(t: TestContext, initial = ["acme-clock"]) {
    const root = mkdtempSync(join(tmpdir(), "gallery-sync-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const local = join(root, "drop-ins");
    mkdirSync(local);

    const entry = (dir: string, name: string, edit?: (entry: Entry) => void) => {
        const tool = name.replaceAll("-", "_");
        const bytes = moduleText.replaceAll("acme-clock", name).replaceAll("acme_clock", tool);
        const value = structuredClone(template);
        value.name = name;
        value.declares.extensions = [name];
        value.declares.tools = value.declares.readOnlyTools = [tool];
        value.files = [
            {
                name: `${name}.ts`,
                size: Buffer.byteLength(bytes),
                sha256: createHash("sha256").update(bytes).digest("hex"),
            },
        ];
        edit?.(value);
        writeFileSync(join(local, `${name}.ts`), bytes);
        writeEntry(dir, value);
    };
    const seed = join(root, "seed");
    git(root, "init", "-q", "-b", "main", seed);
    mkdirSync(join(seed, "entries"));
    mkdirSync(join(seed, ".github/workflows"), { recursive: true });
    writeFileSync(join(seed, "entries/.gitkeep"), "");
    for (const name of initial) entry(seed, name);
    buildIndex(seed);
    const checkpoint = commit(seed, "Initial entries");
    writeFileSync(join(seed, ".github/gallery-upstream"), `${checkpoint}\n`);
    const start = commit(seed, "Configure the sync checkpoint");
    const remotes = { fork: join(root, "fork.git"), upstream: join(root, "upstream.git") };
    for (const remote of Object.values(remotes)) git(root, "clone", "-q", "--bare", seed, remote);

    let clones = 0;
    const checkout = (side: keyof typeof remotes = "fork") => {
        const dir = join(root, `checkout-${++clones}`);
        git(root, "clone", "-q", remotes[side], dir);
        return dir;
    };
    const change = (side: keyof typeof remotes, edit: (dir: string) => void) => {
        const dir = checkout(side);
        edit(dir);
        const revision = commit(dir, `Edit ${side}`);
        git(dir, "push", "-q", "origin", `HEAD:${main}`);
        return revision;
    };
    const plan = (dir = checkout()) => prepareSync(dir, remotes, head(dir));
    return { checkout, change, entry, local, plan, remotes, start };
}

type Gallery = ReturnType<typeof gallery>;

function validate(g: Gallery) {
    const plan = g.plan();
    assert.ok(plan.tree, "Expected an update to validate");
    const candidate = { ...plan, tree: plan.tree };
    const validator = g.checkout();
    assert.deepEqual(prepareSync(validator, g.remotes, plan.base, candidate), candidate);
    checked(
        run(
            validator,
            process.execPath,
            join(repo, "scripts/validate.ts"),
            "--pocket",
            pocket,
            "--entries",
            "entries",
            "--local",
            g.local,
        ),
    );
    return { candidate, index: readFileSync(join(validator, "index.json"), "utf8") };
}

function sync(g: Gallery) {
    const { candidate, index } = validate(g);
    const writer = g.checkout();
    assert.deepEqual(prepareSync(writer, g.remotes, candidate.base, candidate), candidate);
    assert.equal(readFileSync(join(writer, "index.json"), "utf8"), index);
    const published = publishSync(writer, g.remotes.fork, candidate);
    assert.equal(head(g.remotes.fork), published);
    assert.equal(head(g.remotes.upstream), candidate.upstream);
    assert.equal(
        git(g.remotes.fork, "show", "-s", "--format=%P", published),
        `${candidate.base} ${candidate.upstream}`,
    );
    assert.equal(git(g.remotes.fork, "rev-parse", `${published}^{tree}`), candidate.tree);
    assert.deepEqual(readFileSync(join(g.checkout(), "index.json"), "utf8"), index);
    assert.equal(
        git(g.remotes.fork, "show", `${published}:.github/gallery-upstream`),
        candidate.upstream,
    );
    return JSON.parse(index) as { repo: string; extensions: Entry[] };
}

function refuses(g: Gallery, reason: RegExp, attempt = () => g.plan()) {
    const before = head(g.remotes.fork);
    assert.throws(attempt, reason);
    assert.equal(head(g.remotes.fork), before, "Refusing a sync must not change fork main");
}

test("a behind-only fork fetches and merges the exact upstream head; a rerun is a no-op", (t) => {
    const g = gallery(t);
    const upstream = g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    const fresh = g.checkout();
    assert.notEqual(run(fresh, "git", "cat-file", "-e", upstream).status, 0);
    assert.equal(head(g.remotes.fork), g.start);
    const index = sync(g);
    assert.equal(index.repo, "https://github.com/vitalNohj/pi-pocket-extensions");
    assert.deepEqual(
        index.extensions.map((entry: Entry) => entry.name),
        ["acme-clock", "upstream-clock"],
    );
    assert.deepEqual(index.extensions[0].author, template.author);
    const before = head(g.remotes.fork);
    assert.deepEqual(g.plan(), { base: before, upstream });
    assert.equal(head(g.remotes.fork), before);
});

test("a clean divergence keeps the fork-only entry and adds the upstream entry", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) => g.entry(dir, "fork-clock"));
    g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    const index = sync(g);
    assert.deepEqual(
        index.extensions.map((entry: Entry) => entry.name),
        ["acme-clock", "fork-clock", "upstream-clock"],
    );
});

test("upstream removal and revocation reach the same validated index", (t) => {
    const g = gallery(t, ["acme-clock", "old-clock"]);
    const revocation = { commit: template.source.commit, reason: "Withdrawn upstream" };
    g.change("upstream", (dir) => {
        rmSync(join(dir, "entries/old-clock.json"));
        g.entry(dir, "acme-clock", (entry) => {
            entry.revoked = [revocation];
        });
    });
    rmSync(join(g.local, "acme-clock.ts")); // A withdrawn entry does not load the revoked code.
    const index = sync(g);
    assert.deepEqual(
        index.extensions.map((entry: Entry) => entry.name),
        ["acme-clock"],
    );
    assert.deepEqual(index.extensions[0].revoked, [revocation]);
    assert.notEqual(
        run(g.remotes.fork, "git", "cat-file", "-e", `${main}:entries/old-clock.json`).status,
        0,
    );
});

test("conflicting edits to one entry stop the sync", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.title = "Fork clock";
        }),
    );
    g.change("upstream", (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.title = "Upstream clock";
        }),
    );
    refuses(g, /Catalog merge conflict: \["entries\/acme-clock\.json"\]/);
});

test("disjoint edits to one entry merge and validate together", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.title = "Fork clock";
        }),
    );
    g.change("upstream", (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.version = "1.1.0";
        }),
    );
    const index = sync(g);
    assert.equal(index.extensions[0]!.title, "Fork clock");
    assert.equal(index.extensions[0]!.version, "1.1.0");
});

test("the validator refuses a duplicate claimed tool name in a clean merge", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) => g.entry(dir, "fork-clock"));
    g.change("upstream", (dir) =>
        g.entry(dir, "upstream-clock", (entry) => {
            entry.declares.tools = entry.declares.readOnlyTools = ["fork_clock"];
        }),
    );
    refuses(g, /entries\/fork-clock\.json has the tool fork_clock too/, () => sync(g));
});

test("an index-only conflict is resolved by rebuilding the index", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) => {
        g.entry(dir, "fork-clock");
        buildIndex(dir);
    });
    g.change("upstream", (dir) => {
        g.entry(dir, "upstream-clock");
        buildIndex(dir);
    });
    const dir = g.checkout();
    git(dir, "fetch", g.remotes.upstream, main);
    const merge = run(
        dir,
        "git",
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "HEAD",
        "FETCH_HEAD",
    );
    assert.equal(merge.status, 1, merge.stderr);
    assert.deepEqual(merge.stdout.trim().split("\n").slice(1), ["index.json"]);
    const index = sync(g);
    assert.deepEqual(
        index.extensions.map((entry: Entry) => entry.name),
        ["acme-clock", "fork-clock", "upstream-clock"],
    );
});

test("non-catalog upstream workflow changes stop the sync, even if later reverted", (t) => {
    const g = gallery(t);
    const workflow = ".github/workflows/validate.yml";
    g.change("upstream", (dir) => {
        mkdirSync(join(dir, ".github/workflows"), { recursive: true });
        writeFileSync(join(dir, workflow), "name: A change for maintainer review\n");
    });
    refuses(g, /Upstream history changes non-catalog paths:.*validate\.yml/);
    g.change("upstream", (dir) => rmSync(join(dir, workflow)));
    refuses(g, /Upstream history changes non-catalog paths:.*validate\.yml/);
});

test("a JSON symlink is not a catalog file", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) =>
        symlinkSync("acme-clock.json", join(dir, "entries/other-clock.json")),
    );
    refuses(g, /Catalog path must be a regular, non-executable file: "entries\/other-clock\.json"/);
});

test("an upstream rewind past the last sync stops the sync, even to a known commit", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    sync(g);
    git(g.remotes.upstream, "update-ref", main, g.start);
    refuses(g, /Upstream history changed: main no longer contains/);
});

test("a load test failure stops the sync", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.declares.readOnlyTools = [];
        }),
    );
    refuses(g, /declares\.readOnlyTools does not have "acme_clock"/, () => sync(g));
});

test("a writer refuses a tree other than the planned tree", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    const plan = g.plan();
    refuses(g, /does not match planned tree/, () =>
        prepareSync(g.checkout(), g.remotes, plan.base, {
            upstream: plan.upstream,
            tree: "0".repeat(40),
        }),
    );
});

test("if upstream main advances after planning, the writer refuses the changed source", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    const { candidate } = validate(g);
    g.change("upstream", (dir) => g.entry(dir, "new-clock"));
    refuses(g, /Upstream main changed after planning/, () =>
        prepareSync(g.checkout(), g.remotes, candidate.base, candidate),
    );
});

test("if main advances during validation, the writer leaves the new head intact", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    const { candidate } = validate(g);
    const writer = g.checkout();
    g.change("fork", (dir) => g.entry(dir, "fork-clock"));
    refuses(g, /Fork main or checkout changed/, () =>
        prepareSync(writer, g.remotes, candidate.base, candidate),
    );
});

test("the push checks the advertised head even if a concurrent change would still allow a fast-forward", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    g.change("fork", (dir) => g.entry(dir, "fork-clock"));
    const { candidate } = validate(g);
    const writer = g.checkout();
    prepareSync(writer, g.remotes, candidate.base, candidate);
    // Model a rewind in this disposable remote after the writer has reproduced the tree.
    git(g.remotes.fork, "update-ref", main, g.start, candidate.base);
    refuses(g, /Refusing push: expected fork main at/, () =>
        publishSync(writer, g.remotes.fork, candidate),
    );
});
