// Use two local bare remotes and a fresh checkout for each job. Only fixture code runs in the validator.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Pull } from "../scripts/sync-github.ts";
import {
    OVERLAY_MAX_BYTES,
    checkPullHistory,
    checkPullPaths,
    freshValidationTimeout,
    logValidationResult,
    prepareSync,
    publishPlannedSync,
    publishSync,
    readSyncState,
    writeSyncState,
} from "../scripts/sync-upstream.ts";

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
    source: { repo: string; commit: string };
    files: { name: string; size: number; sha256: string }[];
    declares: { extensions: string[]; tools: string[]; readOnlyTools: string[] };
    revoked?: { commit: string; reason: string }[];
};
const main = "refs/heads/main";
const fixtureValidator = "a".repeat(64);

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
    mkdirSync(join(seed, "docs/guides"), { recursive: true });
    writeFileSync(join(seed, "README.md"), "Gallery overview\n");
    writeFileSync(join(seed, "CONTRIBUTING.md"), "Contribution guide\n");
    writeFileSync(join(seed, "docs/guides/start.md"), "Getting started\n");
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
    git(remotes.upstream, "config", "uploadpack.allowFilter", "true");
    git(remotes.upstream, "config", "uploadpack.allowReachableSHA1InWant", "true");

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
    const pull = (number: number, edit: (dir: string) => void, from?: string): Pull => {
        const dir = checkout("upstream");
        if (from) git(dir, "checkout", "-q", "--detach", from);
        edit(dir);
        const revision = commit(dir, "Submit an upstream change");
        git(dir, "push", "-q", "origin", `+HEAD:refs/pull/${number}/head`);
        return { number, head: revision };
    };
    const plan = (dir = checkout()) => prepareSync(dir, remotes, head(dir));
    return { checkout, change, entry, local, plan, pull, remotes, start };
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

function refuses(g: Gallery, reason: RegExp, attempt: () => unknown = () => g.plan()) {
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

function publishDocumentation(g: Gallery) {
    const plan = g.plan();
    assert.ok(plan.tree);
    const candidate = { ...plan, tree: plan.tree };
    const writer = g.checkout();
    assert.deepEqual(prepareSync(writer, g.remotes, candidate.base, candidate), candidate);
    const published = publishSync(writer, g.remotes.fork, candidate);
    assert.equal(head(g.remotes.fork), published);
    assert.equal(git(g.remotes.fork, "rev-parse", published + "^{tree}"), candidate.tree);
    return g.checkout();
}

test("documentation-only edits, additions, removals, and renames publish", (t) => {
    const g = gallery(t);
    const upstream = g.change("upstream", (dir) => {
        writeFileSync(join(dir, "README.md"), "Updated overview\n");
        writeFileSync(join(dir, "CONTRIBUTING.md"), "Updated contributions\n");
        writeFileSync(join(dir, "docs/guides/new.md"), "New guide\n");
        git(dir, "mv", "docs/guides/start.md", "docs/guides/renamed.md");
    });
    let result = publishDocumentation(g);
    assert.equal(readFileSync(join(result, "README.md"), "utf8"), "Updated overview\n");
    assert.equal(readFileSync(join(result, "CONTRIBUTING.md"), "utf8"), "Updated contributions\n");
    assert.equal(readFileSync(join(result, "docs/guides/new.md"), "utf8"), "New guide\n");
    assert.equal(readFileSync(join(result, "docs/guides/renamed.md"), "utf8"), "Getting started\n");
    assert.equal(readFileSync(join(result, ".github/gallery-upstream"), "utf8"), upstream + "\n");
    assert.throws(() => readFileSync(join(result, "docs/guides/start.md")), { code: "ENOENT" });
    g.change("upstream", (dir) => rmSync(join(dir, "docs/guides/new.md")));
    result = publishDocumentation(g);
    assert.throws(() => readFileSync(join(result, "docs/guides/new.md")), { code: "ENOENT" });
    assert.equal(g.plan().tree, undefined);
});

for (const update of ["listing", "revocation"]) {
    test("documentation merges with an upstream " + update, (t) => {
        const g = gallery(t);
        g.change("fork", (dir) => writeFileSync(join(dir, "docs/fork.md"), "Fork guide\n"));
        const revoked = { commit: template.source.commit, reason: "Withdrawn upstream" };
        g.change("upstream", (dir) => {
            writeFileSync(join(dir, "README.md"), "New upstream overview\n");
            writeFileSync(join(dir, "docs/guides/start.md"), "New upstream guide\n");
            if (update === "listing") {
                g.entry(dir, "new-clock");
            } else {
                g.entry(dir, "acme-clock", (entry) => {
                    entry.revoked = [revoked];
                });
            }
        });
        const result = publishDocumentation(g);
        assert.equal(readFileSync(join(result, "README.md"), "utf8"), "New upstream overview\n");
        assert.equal(
            readFileSync(join(result, "docs/guides/start.md"), "utf8"),
            "New upstream guide\n",
        );
        assert.equal(readFileSync(join(result, "docs/fork.md"), "utf8"), "Fork guide\n");
        const index = JSON.parse(readFileSync(join(result, "index.json"), "utf8")) as {
            extensions: Entry[];
        };
        if (update === "listing") {
            assert.deepEqual(
                index.extensions.map((entry) => entry.name),
                ["acme-clock", "new-clock"],
            );
        } else assert.deepEqual(index.extensions[0].revoked, [revoked]);
    });
}

for (const path of ["README.md", "CONTRIBUTING.md", "docs/guides/start.md"]) {
    test("documentation conflict at " + path + " leaves main unchanged", (t) => {
        const g = gallery(t);
        g.change("fork", (dir) => writeFileSync(join(dir, path), "Fork edit\n"));
        g.change("upstream", (dir) => writeFileSync(join(dir, path), "Upstream edit\n"));
        refuses(g, /merge conflict/);
    });
    for (const mode of ["symlink", "executable"]) {
        test("documentation " + mode + " at " + path + " is refused", (t) => {
            const g = gallery(t);
            g.change("upstream", (dir) => {
                if (mode === "symlink") {
                    rmSync(join(dir, path));
                    symlinkSync("/outside-gallery", join(dir, path));
                } else chmodSync(join(dir, path), 0o755);
            });
            refuses(g, /Sync path must be a regular, non-executable file/);
        });
    }
}

for (const path of [
    ".github/workflows/validate.yml",
    "schema/entry.schema.json",
    "scripts/build-index.ts",
    "scripts/validate.ts",
    ".github/sync-hooks/pre-push",
    "schema/index.schema.json",
    "package.json",
    "docs/AGENTS.md",
    "docs/guides/claude.md",
    "docs/guides/script.sh",
    "AGENTS.md",
]) {
    test("documentation mixed with " + path + " is refused", (t) => {
        const g = gallery(t);
        g.change("upstream", (dir) => {
            writeFileSync(join(dir, "README.md"), "Clean documentation update\n");
            mkdirSync(join(dir, path, ".."), { recursive: true });
            writeFileSync(join(dir, path), "Requires maintainer review\n");
        });
        // Approved scope: a clean merge is not approval for source or configuration changes.
        const oracle = g.checkout();
        git(oracle, "fetch", g.remotes.upstream, main);
        git(oracle, "merge-tree", "--write-tree", "HEAD", "FETCH_HEAD");
        refuses(g, /Upstream history changes paths outside catalog and documentation/);
        g.change("upstream", (dir) => g.entry(dir, "later-clock"));
        refuses(g, /Upstream history changes paths outside catalog and documentation/);
    });
}

test("non-catalog upstream workflow history is refused even after a reversion", (t) => {
    const g = gallery(t);
    const workflow = ".github/workflows/validate.yml";
    g.change("upstream", (dir) => {
        mkdirSync(join(dir, ".github/workflows"), { recursive: true });
        writeFileSync(join(dir, workflow), "name: A change for maintainer review\n");
    });
    refuses(g, /Upstream history changes paths outside catalog and documentation/);
    g.change("upstream", (dir) => rmSync(join(dir, workflow)));
    refuses(g, /Upstream history changes paths outside catalog and documentation/);
    g.change("upstream", (dir) => g.entry(dir, "later-clock"));
    refuses(g, /Upstream history changes paths outside catalog and documentation/);
});

// Oracle: the approved catalog/Markdown policy requires review of all source history.
// A clean Git merge and a later safety withdrawal cannot authorize a schema change.
test("an unreviewed schema change blocks a later revocation", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) => g.entry(dir, "fork-clock"));
    const schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $comment: "Upstream clarification",
    };
    g.change("upstream", (dir) => {
        mkdirSync(join(dir, "schema"));
        writeFileSync(join(dir, "schema/entry.schema.json"), JSON.stringify(schema));
    });
    const oracle = g.checkout();
    git(oracle, "fetch", g.remotes.upstream, main);
    git(oracle, "merge-tree", "--write-tree", "HEAD", "FETCH_HEAD");
    refuses(g, /Upstream history changes paths outside catalog and documentation/);
    const revoked = { commit: template.source.commit, reason: "Withdrawn upstream" };
    g.change("upstream", (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.revoked = [revoked];
        }),
    );
    refuses(g, /Upstream history changes paths outside catalog and documentation/);
});

test("candidate source cannot replace the running sync tools", (t) => {
    const g = gallery(t);
    assert.throws(
        () => prepareSync(repo, g.remotes, g.start),
        /separate from the trusted sync tools/,
    );
});

for (const path of [".github", ".github/gallery-upstream"]) {
    test("a symlink at " + path + " cannot redirect the checkpoint write", (t) => {
        const g = gallery(t);
        g.change("upstream", (dir) => {
            rmSync(join(dir, path), { recursive: true });
            symlinkSync("../outside-gallery", join(dir, path));
        });
        refuses(g, /Upstream history changes paths outside catalog and documentation/);
    });
}

test("removing upstream sync configuration requires review", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => rmSync(join(dir, ".github"), { recursive: true }));
    refuses(g, /Upstream history changes paths outside catalog and documentation/);
});

test("a JSON symlink is not a catalog file", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) =>
        symlinkSync("acme-clock.json", join(dir, "entries/other-clock.json")),
    );
    refuses(g, /Sync path must be a regular, non-executable file: "entries\/other-clock\.json"/);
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

test("the writer refuses an upstream advance during the final open-head query", async (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => g.entry(dir, "upstream-clock"));
    const dir = g.checkout();
    const plan = g.plan(dir);
    assert.ok(plan.tree);
    t.mock.method(globalThis, "fetch", async () => {
        g.change("upstream", (checkout) => g.entry(checkout, "latest-clock"));
        return Response.json([]);
    });
    await assert.rejects(
        publishPlannedSync(dir, g.remotes, { ...plan, tree: plan.tree }, []),
        /Upstream main or the open pull requests changed/,
    );
    assert.equal(head(g.remotes.fork), plan.base);
});

test("a large open-head or skip list is not passed in workflow environment variables", () => {
    const workflow = readFileSync(join(repo, ".github/workflows/sync-upstream.yml"), "utf8");
    assert.ok(
        !/\bGALLERY_(PULLS|ACCEPTED|SKIPPED)\b/.test(workflow),
        "Linux limits the size of a single environment entry; use a file for each list",
    );
});

test("the handoff requests retention for GitHub's 30-day job retry window", () => {
    const workflow = readFileSync(join(repo, ".github/workflows/sync-upstream.yml"), "utf8");
    const upload =
        workflow.split("- name: Save the handoff for this run")[1]?.split("- name:")[0] ?? "";
    assert.match(upload, /^ +retention-days: 30$/m);
});

test("the file handoff keeps large lists and rejects changes to the validated bytes or base", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gallery-handoff-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "gallery-sync.json");
    const pulls = Array.from({ length: 2400 }, (_, i) => ({
        number: i + 1,
        head: (i + 1).toString(16).padStart(40, "0"),
    }));
    assert.ok(Buffer.byteLength(JSON.stringify(pulls)) > 128 * 1024);
    const state = {
        base: "a".repeat(40),
        upstream: "b".repeat(40),
        tree: "c".repeat(40),
        validator: fixtureValidator,
        pulls,
        accepted: pulls.slice(0, 1),
        skipped: pulls.slice(1).map(({ number }) => ({ number, reason: "scope" as const })),
    };
    const sha = writeSyncState(file, state);
    assert.match(sha, /^[0-9a-f]{64}$/);
    assert.deepEqual(readSyncState(file, sha, state.base), state);
    assert.throws(() => readSyncState(file, sha, state.upstream), /different fork revision/);
    writeFileSync(file, "\n", { flag: "a" });
    assert.throws(() => readSyncState(file, sha, state.base), /handoff digest does not match/);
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

function syncPulls(g: Gallery, open: Pull[], deadline?: number, validator = fixtureValidator) {
    const upstream = head(g.remotes.upstream);
    const planner = g.checkout();
    const plan = prepareSync(planner, g.remotes, head(planner), undefined, {
        open,
        validator,
        validate: (dir, only) => {
            if (only?.length && deadline !== undefined && Date.now() >= deadline) return "deferred";
            const result = run(
                dir,
                process.execPath,
                join(repo, "scripts/validate.ts"),
                "--pocket",
                pocket,
                "--entries",
                "entries",
                "--local",
                g.local,
                ...(only?.length === 0
                    ? ["--metadata-only"]
                    : (only?.flatMap((name) => ["--only", name]) ?? [])),
            );
            if (result.status !== 0) console.log(result.stderr + result.stdout);
            return result.status === 0;
        },
    });
    if (plan.tree) {
        const writer = g.checkout();
        const replay = prepareSync(writer, g.remotes, plan.base, plan, {
            open: plan.accepted!,
            replay: true,
            validator,
        });
        assert.equal(replay.tree, plan.tree);
        assert.deepEqual(replay.accepted, plan.accepted);
        const published = publishSync(writer, g.remotes.fork, { ...plan, tree: plan.tree });
        assert.equal(git(g.remotes.fork, "rev-parse", `${published}^{tree}`), plan.tree);
    }
    assert.equal(head(g.remotes.upstream), upstream);
    return plan;
}

function forkFile(g: Gallery, path: string): string {
    return git(g.remotes.fork, "show", `${main}:${path}`);
}

function forkIndex(g: Gallery): Entry[] {
    return (JSON.parse(forkFile(g, "index.json")) as { extensions: Entry[] }).extensions;
}

test("a clean pull request carries its entry and Markdown, not its index or Git history", (t) => {
    const g = gallery(t);
    const pull = g.pull(1, (dir) => {
        g.entry(dir, "new-clock");
        writeFileSync(join(dir, "docs/guides/start.md"), "The new clock\n");
        writeFileSync(join(dir, "index.json"), "ignored; the index is rebuilt\n");
    });
    const first = syncPulls(g, [pull]);
    assert.deepEqual(first.accepted, [pull]);
    assert.deepEqual(first.skipped, []);
    assert.deepEqual(
        forkIndex(g).map((entry) => entry.name),
        ["acme-clock", "new-clock"],
    );
    assert.equal(forkFile(g, "docs/guides/start.md"), "The new clock");
    assert.equal(run(g.checkout(), "git", "cat-file", "-e", pull.head).status, 1);
    assert.equal(syncPulls(g, [pull]).tree, undefined, "same snapshot does not publish again");
});

test("an updated pull request replaces its old catalog edit when main also advances", (t) => {
    const g = gallery(t);
    const update = (version: string) =>
        g.pull(2, (dir) =>
            g.entry(dir, "acme-clock", (entry) => {
                entry.version = version;
            }),
        );
    assert.deepEqual(syncPulls(g, [update("1.1.0")]).skipped, []);
    assert.equal(forkIndex(g)[0]!.version, "1.1.0");
    const upstream = g.change("upstream", (dir) => g.entry(dir, "official-clock"));
    const refreshed = update("1.2.0");
    const plan = syncPulls(g, [refreshed]);
    assert.deepEqual(plan.accepted, [refreshed]);
    assert.equal(forkFile(g, ".github/gallery-upstream"), upstream);
    assert.deepEqual(
        forkIndex(g).map(({ name, version }) => [name, version]),
        [
            ["acme-clock", "1.2.0"],
            ["official-clock", template.version],
        ],
    );
});

test("closing without merging removes additions and restores the preimages of edits and deletions", (t) => {
    const g = gallery(t);
    const submission = g.pull(3, (dir) => {
        g.entry(dir, "pending-clock");
        g.entry(dir, "acme-clock", (entry) => {
            entry.version = "1.1.0";
        });
        rmSync(join(dir, "docs/guides/start.md"));
    });
    assert.deepEqual(syncPulls(g, [submission]).accepted, [submission]);
    assert.equal(forkIndex(g).length, 2);
    assert.notEqual(
        run(g.remotes.fork, "git", "cat-file", "-e", `${main}:docs/guides/start.md`).status,
        0,
    );
    assert.ok(syncPulls(g, []).tree);
    assert.deepEqual(
        forkIndex(g).map(({ name, version }) => [name, version]),
        [["acme-clock", template.version]],
    );
    assert.equal(forkFile(g, "docs/guides/start.md"), "Getting started");
    assert.notEqual(
        run(g.remotes.fork, "git", "cat-file", "-e", `${main}:.github/gallery-pulls.json`).status,
        0,
    );
    assert.equal(syncPulls(g, []).tree, undefined);
});

test("a fork name clash skips that pull request but does not stop a clean neighbor", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) =>
        g.entry(dir, "fork-clock", (entry) => {
            entry.title = "Fork clock";
        }),
    );
    const clash = g.pull(4, (dir) =>
        g.entry(dir, "fork-clock", (entry) => {
            entry.title = "Other clock";
        }),
    );
    const clean = g.pull(5, (dir) => g.entry(dir, "another-clock"));
    const plan = syncPulls(g, [clash, clean]);
    assert.deepEqual(plan.skipped, [{ number: clash.number, reason: "fork" }]);
    assert.deepEqual(plan.accepted, [clean]);
    assert.equal(forkIndex(g).find((entry) => entry.name === "fork-clock")!.title, "Fork clock");
});

test("fork edits to a mirrored entry win on update and survive closure", (t) => {
    const g = gallery(t);
    const pull = () => g.pull(6, (dir) => g.entry(dir, "taken-clock"));
    syncPulls(g, [pull()]);
    g.change("fork", (dir) =>
        g.entry(dir, "taken-clock", (entry) => {
            entry.title = "Fork edit";
        }),
    );
    const next = pull();
    assert.deepEqual(syncPulls(g, [next]).skipped, [{ number: next.number, reason: "fork" }]);
    syncPulls(g, []);
    assert.equal(forkIndex(g).find((entry) => entry.name === "taken-clock")!.title, "Fork edit");
});

test("a Markdown conflict skips the whole submission without changing the fork", (t) => {
    const g = gallery(t);
    g.change("fork", (dir) => writeFileSync(join(dir, "README.md"), "Fork change\n"));
    const pull = g.pull(7, (dir) => {
        g.entry(dir, "conflicting-clock");
        writeFileSync(join(dir, "README.md"), "Pending change\n");
    });
    const plan = syncPulls(g, [pull]);
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "conflict" }]);
    assert.equal(plan.tree, undefined);
    assert.equal(forkFile(g, "README.md"), "Fork change");
});

test("a pull request that touches scripts is refused even when it reverts the change", (t) => {
    const g = gallery(t);
    const pull = g.pull(8, (dir) => {
        mkdirSync(join(dir, "scripts"));
        const path = join(dir, "scripts/validate.ts");
        writeFileSync(path, "A script that requires maintainer review\n");
        commit(dir, "Edit a script");
        rmSync(path);
        g.entry(dir, "unreviewed-clock");
    });
    const plan = syncPulls(g, [pull]);
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "scope" }]);
    assert.deepEqual(plan.accepted, []);
    assert.equal(forkIndex(g).length, 1);
});

test("a Markdown-only submission is reported without changing the fork", (t) => {
    const g = gallery(t);
    const pull = g.pull(55, (dir) => {
        writeFileSync(join(dir, "README.md"), "A pending documentation edit\n");
    });
    const dir = g.checkout();
    const plan = prepareSync(dir, g.remotes, head(dir), undefined, {
        open: [pull],
        validator: fixtureValidator,
        validate: () => true,
    });
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "entryRequired" }]);
    assert.deepEqual(plan.accepted, []);
    assert.equal(plan.tree, undefined);
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "Gallery overview\n");
});

test("pending Markdown paths must fit the Linux checkout in bytes", () => {
    const doc = (count: number) => `docs/${"é".repeat(count)}.md`;
    assert.doesNotThrow(() => checkPullPaths([doc(126)]));
    assert.throws(() => checkPullPaths([doc(127)]), {
        reason: "scope",
        message: /checkout path is too long/,
    });
    const longest = `docs/${`${"d".repeat(240)}/`.repeat(16)}${"e".repeat(231)}.md`;
    assert.equal(Buffer.byteLength(longest), 4095);
    assert.doesNotThrow(() => checkPullPaths([longest]));
    const long = `docs/${Array(18).fill("d".repeat(240)).join("/")}/guide.md`;
    assert.throws(() => checkPullPaths([long]), {
        reason: "scope",
        message: /checkout path is too long/,
    });
});

test("scope checks refuse a submission without downloading its file contents", (t) => {
    const g = gallery(t);
    const path = "docs/reference.txt";
    const pull = g.pull(25, (dir) => {
        g.entry(dir, "reference-clock");
        writeFileSync(join(dir, path), "A reference document outside the Markdown scope\n");
    });
    const dir = g.checkout();
    const plan = prepareSync(dir, g.remotes, head(dir), undefined, {
        open: [pull],
        validator: fixtureValidator,
        validate: () => true,
    });
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "scope" }]);
    const blob = git(dir, "rev-parse", `${pull.head}:${path}`);
    assert.notEqual(run(dir, "git", "--no-lazy-fetch", "cat-file", "-e", blob).status, 0);
});

test("an unavailable head does not stop the sync from including a clean neighbor", (t) => {
    const g = gallery(t);
    const missing = { number: 27, head: "b".repeat(40) };
    const clean = g.pull(28, (dir) => g.entry(dir, "available-clock"));
    const plan = syncPulls(g, [missing, clean]);
    assert.deepEqual(plan.skipped, [{ number: missing.number, reason: "fetch" }]);
    assert.deepEqual(plan.accepted, [clean]);
});

test("an unavailable mirrored head cannot block an official revocation", (t) => {
    const g = gallery(t);
    const pull = g.pull(29, (dir) => g.entry(dir, "mirrored-clock"));
    assert.deepEqual(syncPulls(g, [pull]).accepted, [pull]);

    git(g.remotes.upstream, "update-ref", "-d", `refs/pull/${pull.number}/head`);
    const revoked = { commit: "f".repeat(40), reason: "Archived version" };
    g.change("upstream", (dir) => {
        g.entry(dir, "acme-clock", (entry) => {
            entry.revoked = [revoked];
        });
    });
    const plan = syncPulls(g, [pull]);
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "fetch" }]);
    assert.deepEqual(
        forkIndex(g).map(({ name }) => name),
        ["acme-clock"],
    );
    assert.deepEqual(forkIndex(g)[0]!.revoked, [revoked]);
});

test("the shared fetch budget defers open submissions but still builds official updates", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => g.entry(dir, "official-clock"));
    const first = g.pull(30, (dir) => g.entry(dir, "first-clock"));
    const second = g.pull(31, (dir) => g.entry(dir, "second-clock"));
    const dir = g.checkout();
    const plan = prepareSync(dir, g.remotes, head(dir), undefined, {
        open: [first, second],
        validator: fixtureValidator,
        fetchBudgetMs: 0,
        validate: () => true,
    });
    assert.deepEqual(plan.skipped, [
        { number: first.number, reason: "fetchDeferred" },
        { number: second.number, reason: "fetchDeferred" },
    ]);
    assert.deepEqual(plan.accepted, []);
    assert.ok(plan.tree);
    assert.ok(git(dir, "ls-tree", plan.tree, "entries/official-clock.json"));
    assert.equal(git(dir, "ls-tree", plan.tree, "entries/first-clock.json"), "");
    assert.equal(git(dir, "for-each-ref", "refs/gallery-pulls"), "");
});

test("the fetch queue resumes at its cursor without changing merge order", (t) => {
    const g = gallery(t);
    const first = g.pull(33, (dir) => {
        g.entry(dir, "first-clock");
        writeFileSync(join(dir, "README.md"), "First edition\n");
    });
    const second = g.pull(34, (dir) => {
        g.entry(dir, "second-clock");
        writeFileSync(join(dir, "README.md"), "Second edition\n");
    });
    const attempt = (fetchBudgetMs: number, fetchCursor?: number) => {
        const dir = g.checkout();
        let time = 0;
        return prepareSync(dir, g.remotes, head(dir), undefined, {
            open: [first, second],
            validator: fixtureValidator,
            fetchBudgetMs,
            fetchCursor,
            fetchClock: () => (time += 5000),
            validate: () => true,
        });
    };
    const initial = attempt(30_000);
    assert.deepEqual(initial.accepted, [first]);
    assert.deepEqual(initial.skipped, [{ number: second.number, reason: "fetchDeferred" }]);
    assert.equal(initial.fetchCursor, second.number);

    const resumed = attempt(30_000, initial.fetchCursor);
    assert.deepEqual(resumed.accepted, [second]);
    assert.deepEqual(resumed.skipped, [{ number: first.number, reason: "fetchDeferred" }]);
    assert.equal(resumed.fetchCursor, first.number);

    const complete = attempt(120_000, second.number);
    assert.deepEqual(complete.accepted, [first]);
    assert.deepEqual(complete.skipped, [{ number: second.number, reason: "conflict" }]);
    assert.equal(complete.fetchCursor, undefined);
});

test("a deferred older head keeps priority over a conflicting replacement", (t) => {
    const g = gallery(t);
    const edit = (number: number, name: string) =>
        g.pull(number, (dir) => {
            g.entry(dir, name);
            writeFileSync(join(dir, "README.md"), `${name}\n`);
        });
    const older = edit(35, "older-clock");
    const newer = edit(36, "newer-clock");
    const unrelated = g.pull(37, (dir) => g.entry(dir, "independent-clock"));
    const open = [older, newer, unrelated];
    const attempt = (
        fetchBudgetMs: number,
        prior?: ReturnType<typeof prepareSync>,
        pulls = open,
    ) => {
        const dir = g.checkout();
        let time = 0;
        const result = prepareSync(dir, g.remotes, head(dir), undefined, {
            open: pulls,
            validator: fixtureValidator,
            fetchBudgetMs,
            fetchCursor: prior ? newer.number : undefined,
            fetchPriorities: prior?.fetchPriorities,
            fetchClock: () => (time += 5000),
            validate: () => true,
        });
        if (result.tree) publishSync(dir, g.remotes.fork, { ...result, tree: result.tree });
        return result;
    };
    const initial = attempt(30_000);
    assert.deepEqual(initial.accepted, [older]);
    g.change("upstream", (dir) => g.entry(dir, "official-clock"));

    const limited = attempt(40_000, initial);
    assert.deepEqual(limited.accepted, [unrelated]);
    assert.deepEqual(limited.skipped, [
        { number: older.number, reason: "fetchDeferred" },
        { number: newer.number, reason: "priorityDeferred" },
    ]);
    assert.ok(forkIndex(g).some(({ name }) => name === "official-clock"));
    assert.equal(forkFile(g, "README.md"), "Gallery overview");
    const stillLimited = attempt(35_000, limited);
    assert.deepEqual(stillLimited.skipped, limited.skipped);
    assert.deepEqual(attempt(40_000, stillLimited, [newer, unrelated]).accepted, [
        newer,
        unrelated,
    ]);
});

test("a publication hold keeps only previously published priority records", (t) => {
    const g = gallery(t);
    const older = g.pull(38, (dir) => g.entry(dir, "published-clock"));
    const unpublished = g.pull(39, (dir) => g.entry(dir, "unpublished-clock"));
    const first = g.checkout();
    const published = prepareSync(first, g.remotes, head(first), undefined, {
        open: [older],
        validator: fixtureValidator,
        validate: () => true,
    });
    assert.ok(published.tree);
    publishSync(first, g.remotes.fork, { ...published, tree: published.tree });

    const next = g.checkout();
    const held = prepareSync(next, g.remotes, head(next), undefined, {
        open: [older, unpublished],
        validator: "b".repeat(64),
        fetchPriorities: published.fetchPriorities,
        validate: (_dir, only) => (only?.includes("published-clock") ? "deferred" : true),
    });
    assert.equal(held.tree, undefined);
    assert.deepEqual(held.accepted, []);
    assert.deepEqual(
        held.fetchPriorities?.map(({ number }) => number),
        [older.number],
    );
});

test("a deferred recheck cannot keep a separate rejected head published", (t) => {
    const g = gallery(t);
    const rejected = g.pull(43, (dir) => g.entry(dir, "rejected-clock"));
    const unresolved = g.pull(44, (dir) => g.entry(dir, "unresolved-clock"));
    const open = [rejected, unresolved];
    const first = g.checkout();
    const published = prepareSync(first, g.remotes, head(first), undefined, {
        open,
        validator: fixtureValidator,
        validate: () => true,
    });
    assert.deepEqual(published.accepted, open);
    assert.ok(published.tree);
    publishSync(first, g.remotes.fork, { ...published, tree: published.tree });

    const next = g.checkout();
    const plan = prepareSync(next, g.remotes, head(next), undefined, {
        open,
        validator: "b".repeat(64),
        validate: (_dir, only) => {
            if (only?.includes("rejected-clock")) return false;
            if (only?.includes("unresolved-clock")) return "deferred";
            return true;
        },
    });
    assert.deepEqual(plan.skipped, [
        { number: rejected.number, reason: "validation" },
        { number: unresolved.number, reason: "deferred" },
    ]);
    assert.ok(plan.tree);
    publishSync(next, g.remotes.fork, { ...plan, tree: plan.tree });
    assert.ok(!forkIndex(g).some(({ name }) => name === "rejected-clock"));
});

test("an unavailable head is not a rejection when another mirrored recheck is deferred", (t) => {
    const g = gallery(t);
    const unavailable = g.pull(46, (dir) => g.entry(dir, "unavailable-clock"));
    const unresolved = g.pull(47, (dir) => g.entry(dir, "unresolved-clock"));
    const open = [unavailable, unresolved];
    const first = g.checkout();
    const published = prepareSync(first, g.remotes, head(first), undefined, {
        open,
        validator: fixtureValidator,
        validate: () => true,
    });
    assert.ok(published.tree);
    publishSync(first, g.remotes.fork, { ...published, tree: published.tree });

    git(g.remotes.upstream, "update-ref", "-d", `refs/pull/${unavailable.number}/head`);
    const next = g.checkout();
    const plan = prepareSync(next, g.remotes, head(next), undefined, {
        open,
        validator: fixtureValidator,
        validate: (_dir, only) => (only === undefined ? true : "deferred"),
    });
    assert.deepEqual(plan.skipped, [
        { number: unavailable.number, reason: "fetch" },
        { number: unresolved.number, reason: "deferred" },
    ]);
    assert.equal(plan.tree, undefined);
});

test("fetch cleanup leaves a separate operation's temporary pack alone", (t) => {
    const g = gallery(t);
    const pull = g.pull(51, (dir) => g.entry(dir, "new-clock"));
    const dir = g.checkout();
    const sharedPack = join(dir, ".git", "objects", "pack", "tmp_pack_neighbor");
    const timeout = checked(run(dir, "sh", "-c", "command -v timeout"));
    const bin = mkdtempSync(join(tmpdir(), "gallery-fetch-fixture-"));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(
        join(bin, "timeout"),
        `#!/bin/sh\nprintf 'Other fetch\\n' > ${JSON.stringify(sharedPack)}\nexec ${JSON.stringify(timeout)} "$@"\n`,
        { mode: 0o700 },
    );
    const savedPath = process.env.PATH!;
    try {
        process.env.PATH = `${bin}:${savedPath}`;
        const plan = prepareSync(dir, g.remotes, head(dir), undefined, {
            open: [pull],
            validator: fixtureValidator,
            validate: () => true,
        });
        assert.deepEqual(plan.accepted, [pull]);
        assert.equal(readFileSync(sharedPack, "utf8"), "Other fetch\n");
    } finally {
        process.env.PATH = savedPath;
    }
});

function withFixtureEnvironment(overrides: Record<string, string>, check: () => void) {
    const saved = Object.keys(overrides).map((name) => [name, process.env[name]] as const);
    try {
        Object.assign(process.env, overrides);
        check();
    } finally {
        for (const [name, value] of saved) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

test("a private fetch does not inherit the candidate's repository paths", (t) => {
    const g = gallery(t);
    const pull = g.pull(52, (dir) => g.entry(dir, "new-clock"));
    const dir = g.checkout();
    const gitDir = join(dir, ".git");
    const objects = join(dir, "..", "candidate-objects");
    renameSync(join(gitDir, "objects"), objects);
    withFixtureEnvironment({ GIT_DIR: gitDir, GIT_OBJECT_DIRECTORY: objects }, () => {
        const plan = prepareSync(dir, g.remotes, head(dir), undefined, {
            open: [pull],
            validator: fixtureValidator,
            validate: () => true,
        });
        assert.deepEqual(plan.accepted, [pull]);
        assert.equal(git(dir, "rev-parse", "FETCH_HEAD"), g.start);
        assert.equal(process.env.GIT_OBJECT_DIRECTORY, objects);
    });
});

test("a private fetch can read environment-configured Git alternates", (t) => {
    const g = gallery(t);
    const pull = g.pull(53, (dir) => g.entry(dir, "alternate-clock"));
    const dir = g.checkout();
    const objects = join(dir, ".git", "objects");
    const alternate = "../borrowed: gallery objects";
    renameSync(objects, join(dir, alternate));
    mkdirSync(objects);
    withFixtureEnvironment({ GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(alternate) }, () => {
        const plan = prepareSync(dir, g.remotes, head(dir), undefined, {
            open: [pull],
            validator: fixtureValidator,
            validate: () => true,
        });
        assert.deepEqual(plan.accepted, [pull]);
    });
});

test("a private fetch keeps the TLS peer policy and its relative paths", (t) => {
    const g = gallery(t);
    const pull = g.pull(54, (dir) => g.entry(dir, "proxy-clock"));
    const dir = g.checkout();
    const timeout = checked(run(dir, "sh", "-c", "command -v timeout"));
    const bin = mkdtempSync(join(tmpdir(), "gallery-fetch-config-"));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    const probe = join(bin, "observed-env");
    const trace = join(bin, "git-setup");
    writeFileSync(join(dir, ".git", "config"), "\n[http]\n    sslVerify\n", { flag: "a" });
    const config = [
        ["http.proxy", "https://first.example.invalid"],
        ["core.abbrev", "12"],
        ["http.pinnedpubkey", "sha256//global-fixture"],
        ["http.https://example.invalid/CasePath/.sslcainfo", "/fixture/ca.pem"],
        ["http.https://example.invalid/CasePath/.pinnedpubkey", "./README.md"],
        ["http.proxy", "https://second.example.invalid"],
        ["http.extraheader", "X-Test: do not copy"],
    ];
    const names = [
        "GIT_CONFIG_COUNT",
        ...config.flatMap((_, i) => [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]),
    ];
    const variables = names.map((name) => `"$${name}"`).join(" ");
    writeFileSync(
        join(bin, "timeout"),
        `#!/bin/sh\nprintf '%s\\n' ${variables} > ${JSON.stringify(probe)}\nexport GIT_TRACE_SETUP=${JSON.stringify(trace)}\nexec ${JSON.stringify(timeout)} "$@"\n`,
        { mode: 0o700 },
    );
    const values = [String(config.length), ...config.flat()];
    const overrides = Object.fromEntries(names.map((name, i) => [name, values[i]!]));
    withFixtureEnvironment(
        {
            ...overrides,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            PATH: `${bin}:${process.env.PATH!}`,
        },
        () => {
            const plan = prepareSync(dir, g.remotes, head(dir), undefined, {
                open: [pull],
                validator: fixtureValidator,
                validate: () => true,
            });
            assert.deepEqual(plan.accepted, [pull]);
            assert.ok(
                readFileSync(trace, "utf8")
                    .split("\n")
                    .some((line) => line.endsWith(`setup: cwd: ${dir}`)),
                "Git must resolve relative pin and CA paths from the same directory as the main fetch",
            );
            assert.deepEqual(readFileSync(probe, "utf8").split("\n"), [
                "6",
                "http.sslverify",
                "true",
                ...config[0]!,
                ...config[2]!,
                ...config[3]!,
                ...config[4]!,
                ...config[5]!,
                "",
                "",
                "",
            ]);
        },
    );
});

test("a hard pack limit cannot hold back an unrelated accepted head", (t) => {
    const g = gallery(t);
    const limited = g.pull(48, (dir) => {
        // Use a small pack budget with ordinary fixture commits, not large files.
        for (let revision = 1; revision <= 20; revision++) {
            writeFileSync(join(dir, "README.md"), `Gallery overview, revision ${revision}\n`);
            commit(dir, `Update the guide to revision ${revision}`);
        }
        g.entry(dir, "limited-clock");
    });
    const unresolved = g.pull(49, (dir) => g.entry(dir, "unresolved-clock"));
    const added = g.pull(50, (dir) => g.entry(dir, "independent-clock"));
    const first = g.checkout();
    const published = prepareSync(first, g.remotes, head(first), undefined, {
        open: [limited, unresolved],
        validator: fixtureValidator,
        validate: () => true,
    });
    assert.ok(published.tree);
    publishSync(first, g.remotes.fork, { ...published, tree: published.tree });

    const next = g.checkout();
    const plan = prepareSync(next, g.remotes, head(next), undefined, {
        open: [limited, unresolved, added],
        validator: "b".repeat(64),
        fetchPackMaxBytes: 2048,
        validate: (_dir, only) => (only?.includes("unresolved-clock") ? "deferred" : true),
    });
    assert.deepEqual(plan.skipped, [
        { number: limited.number, reason: "packLimit" },
        { number: unresolved.number, reason: "deferred" },
    ]);
    assert.deepEqual(plan.accepted, [added]);
    assert.ok(plan.tree);
});

test("a planned head cannot reserve a path if the writer did not publish it", (t) => {
    const g = gallery(t);
    const edit = (number: number, name: string) =>
        g.pull(number, (dir) => {
            g.entry(dir, name);
            writeFileSync(join(dir, "README.md"), `${name}\n`);
        });
    const older = edit(41, "older-clock");
    const newer = edit(42, "newer-clock");
    const first = g.checkout();
    const unpublished = prepareSync(first, g.remotes, head(first), undefined, {
        open: [older],
        validator: fixtureValidator,
        validate: () => true,
    });
    assert.deepEqual(unpublished.accepted, [older]);
    assert.ok(unpublished.tree);

    const next = g.checkout();
    let time = 0;
    const plan = prepareSync(next, g.remotes, head(next), undefined, {
        open: [older, newer],
        validator: fixtureValidator,
        fetchPriorities: unpublished.fetchPriorities,
        fetchCursor: newer.number,
        fetchBudgetMs: 30_000,
        fetchClock: () => (time += 5000),
        validate: () => true,
    });
    assert.deepEqual(plan.accepted, [newer]);
    assert.deepEqual(plan.skipped, [{ number: older.number, reason: "fetchDeferred" }]);
});

test("validation logs keep every diagnostic between the markers on one stream", (t) => {
    const out = t.mock.method(process.stdout, "write", () => true);
    const err = t.mock.method(process.stderr, "write", () => true);
    try {
        logValidationResult({
            stdout: "Validation output\n",
            stderr: "Validation diagnostic\n",
            error: new Error("Validation stopped"),
        });
    } finally {
        out.mock.restore();
        err.mock.restore();
    }
    assert.equal(err.mock.calls.length, 0);
    const lines = out.mock.calls
        .map((call) => String(call.arguments[0]))
        .join("")
        .trimEnd()
        .split("\n");
    const marker = /^::stop-commands::([a-f0-9-]+)$/.exec(lines[0]!)?.[1];
    assert.ok(marker);
    assert.deepEqual(lines.slice(1).filter(Boolean), [
        "Validation output",
        "Validation diagnostic",
        "Validation stopped",
        `::${marker}::`,
    ]);
});

test("a load-test failure skips only the failed pull request", (t) => {
    const g = gallery(t);
    const bad = g.pull(9, (dir) =>
        g.entry(dir, "invalid-clock", (entry) => {
            entry.declares.readOnlyTools = [];
        }),
    );
    const good = g.pull(10, (dir) => g.entry(dir, "valid-clock"));
    const plan = syncPulls(g, [bad, good]);
    assert.deepEqual(plan.skipped, [{ number: bad.number, reason: "validation" }]);
    assert.deepEqual(plan.accepted, [good]);
    assert.deepEqual(
        forkIndex(g).map((entry) => entry.name),
        ["acme-clock", "valid-clock"],
    );
});

test("after an upstream merge the official entry replaces the previously mirrored version", (t) => {
    const g = gallery(t);
    const pull = g.pull(11, (dir) => g.entry(dir, "promoted-clock"));
    syncPulls(g, [pull]);
    g.change("upstream", (dir) =>
        g.entry(dir, "promoted-clock", (entry) => {
            entry.version = "1.1.0";
        }),
    );
    syncPulls(g, []);
    assert.equal(forkIndex(g).find((entry) => entry.name === "promoted-clock")!.version, "1.1.0");
});

test("a moved pull request head after planning refuses the stale snapshot", (t) => {
    const g = gallery(t);
    const stale = g.pull(12, (dir) => g.entry(dir, "stale-clock"));
    g.pull(12, (dir) => g.entry(dir, "updated-clock"));
    const writer = g.checkout();
    refuses(g, /changed after planning/, () =>
        prepareSync(writer, g.remotes, head(writer), undefined, {
            open: [stale],
            replay: true,
            validator: fixtureValidator,
        }),
    );
});

test("a Markdown directory-to-file replacement is skipped without blocking a clean neighbor", (t) => {
    const g = gallery(t);
    g.change("upstream", (dir) => {
        mkdirSync(join(dir, "docs/guide.md"));
        writeFileSync(join(dir, "docs/guide.md/intro.md"), "Introduction\n");
    });
    const replace = g.pull(13, (dir) => {
        rmSync(join(dir, "docs/guide.md"), { recursive: true });
        writeFileSync(join(dir, "docs/guide.md"), "Replacement\n");
        g.entry(dir, "replacement-clock");
    });
    const neighbor = g.pull(14, (dir) => g.entry(dir, "neighbor-clock"));
    const plan = syncPulls(g, [replace, neighbor]);
    assert.deepEqual(plan.skipped, [{ number: replace.number, reason: "scope" }]);
    assert.deepEqual(plan.accepted, [neighbor]);
    assert.equal(forkFile(g, "docs/guide.md/intro.md"), "Introduction");
});

test(
    "a submission with a non-UTF-8 Git path is not published",
    { skip: process.platform === "win32" },
    (t) => {
        const g = gallery(t);
        const pull = g.pull(15, (dir) => {
            const path = Buffer.concat([
                Buffer.from(join(dir, "docs/guide-")),
                Buffer.from([0xff]),
                Buffer.from(".md"),
            ]);
            writeFileSync(path, "Guide\n");
            g.entry(dir, "unpublished-clock");
        });
        const plan = syncPulls(g, [pull]);
        assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "scope" }]);
        assert.equal(plan.tree, undefined);
    },
);

test("a submission with an oversized encoded rollback preimage is skipped", (t) => {
    const g = gallery(t);
    const doc = "docs/long.md";
    g.change("upstream", (dir) => {
        writeFileSync(join(dir, doc), Buffer.alloc((OVERLAY_MAX_BYTES * 3) / 4, 65));
    });
    const pull = g.pull(16, (dir) => {
        writeFileSync(join(dir, doc), "Shorter guide\n");
        g.entry(dir, "unpublished-clock");
    });
    const plan = syncPulls(g, [pull]);
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "overlaySize" }]);
    assert.deepEqual(plan.accepted, []);
    assert.equal(
        git(g.remotes.fork, "cat-file", "-s", `${main}:${doc}`),
        String((OVERLAY_MAX_BYTES * 3) / 4),
    );
});

test("reaching the validation deadline records a deferred submission", (t) => {
    const g = gallery(t);
    const pull = g.pull(17, (dir) => g.entry(dir, "deferred-clock"));
    const plan = syncPulls(g, [pull], Date.now());
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "deferred" }]);
    assert.equal(plan.tree, undefined);
});

test("deferring a recheck retains the published version and still removes a closed neighbor", (t) => {
    const g = gallery(t);
    const pull = g.pull(18, (dir) => g.entry(dir, "mirrored-clock"));
    const neighbor = g.pull(22, (dir) => g.entry(dir, "closed-clock"));
    assert.ok(syncPulls(g, [pull, neighbor]).tree);
    const upgraded = syncPulls(g, [pull, neighbor], Date.now(), "b".repeat(64));
    assert.deepEqual(upgraded.skipped, [
        { number: pull.number, reason: "deferred" },
        { number: neighbor.number, reason: "deferred" },
    ]);
    assert.equal(upgraded.tree, undefined);
    const plan = syncPulls(g, [pull], Date.now());
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "retained" }]);
    assert.deepEqual(plan.accepted, [pull]);
    assert.ok(plan.tree);
    assert.deepEqual(
        forkIndex(g).map((entry) => entry.name),
        ["acme-clock", "mirrored-clock"],
    );
    assert.equal(syncPulls(g, [pull], Date.now()).tree, undefined);
});

test("a deferred load recheck cannot block upstream main after a validator change", (t) => {
    const g = gallery(t);
    const pull = g.pull(32, (dir) => g.entry(dir, "mirrored-clock"));
    assert.ok(syncPulls(g, [pull]).tree);
    g.change("upstream", (dir) => g.entry(dir, "official-clock"));
    const plan = syncPulls(g, [pull], Date.now(), "b".repeat(64));
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "deferred" }]);
    assert.ok(plan.tree);
    assert.deepEqual(
        forkIndex(g).map(({ name }) => name),
        ["acme-clock", "official-clock"],
    );
});

test(
    "an unchanged non-Markdown asset with a non-UTF-8 name does not block a submission",
    { skip: process.platform === "win32" },
    (t) => {
        const g = gallery(t);
        const asset = (dir: string) =>
            Buffer.concat([
                Buffer.from(join(dir, "docs/asset-")),
                Buffer.from([0xff]),
                Buffer.from(".txt"),
            ]);
        g.change("fork", (dir) => writeFileSync(asset(dir), "Unchanged asset\n"));
        const pull = g.pull(19, (dir) => g.entry(dir, "independent-clock"));
        assert.deepEqual(syncPulls(g, [pull]).accepted, [pull]);
        assert.equal(readFileSync(asset(g.checkout()), "utf8"), "Unchanged asset\n");
    },
);

test("the rollback size check allows an earlier path to replace a larger later record", (t) => {
    const g = gallery(t);
    const z = "docs/z.md";
    const a = "docs/a.md";
    const middle = `\nkeep\nkeep\n${"x".repeat((OVERLAY_MAX_BYTES * 3) / 4 - 8192)}\nkeep\nkeep\n`;
    const old = g.change("upstream", (dir) => {
        writeFileSync(join(dir, z), `old first${middle}old last\n`);
        writeFileSync(join(dir, a), "a".repeat(16_384));
    });
    const official = `new first${middle}new last\n`;
    g.change("upstream", (dir) => writeFileSync(join(dir, z), official));
    const first = g.pull(20, (dir) => {
        writeFileSync(join(dir, z), `old first${middle}new last\n`);
        g.entry(dir, "first-clock");
    });
    const second = g.pull(
        21,
        (dir) => {
            writeFileSync(join(dir, z), official);
            writeFileSync(join(dir, a), "New guide\n");
            g.entry(dir, "second-clock");
        },
        old,
    );
    const plan = syncPulls(g, [first, second]);
    assert.deepEqual(plan.skipped, []);
    assert.deepEqual(plan.accepted, [first, second]);
    assert.equal(forkFile(g, a), "New guide");
    assert.equal(
        git(g.remotes.fork, "rev-parse", `${main}:${z}`),
        git(g.remotes.upstream, "rev-parse", `${main}:${z}`),
    );
});

test("the fork's deletions of mirrored entries and Markdown survive later runs", (t) => {
    const g = gallery(t);
    const doc = "docs/guides/clock.md";
    const entry = g.pull(23, (dir) => g.entry(dir, "removed-clock"));
    const documented = g.pull(25, (dir) => {
        g.entry(dir, "documented-clock");
        writeFileSync(join(dir, doc), "Clock guide\n");
    });
    const open = [entry, documented];
    assert.ok(syncPulls(g, open).tree);
    g.change("fork", (dir) => {
        rmSync(join(dir, "entries/removed-clock.json"));
        rmSync(join(dir, doc));
    });
    for (let run = 0; run < 2; run++) {
        const plan = syncPulls(g, open);
        assert.deepEqual(
            plan.skipped,
            open.map(({ number }) => ({ number, reason: "fork" })),
        );
        assert.deepEqual(
            forkIndex(g).map((entry) => entry.name),
            ["acme-clock"],
        );
        assert.equal(git(g.remotes.fork, "ls-tree", main, "--", doc), "");
    }
});

test("metadata-only checks must fit the budget and can use time reserved from load checks", () => {
    assert.equal(freshValidationTimeout([], 29_999), undefined);
    assert.equal(freshValidationTimeout([], 30_000), 15_000);
    assert.equal(freshValidationTimeout(["clock"], 194_999), undefined);
    assert.equal(freshValidationTimeout(["clock"], 195_000), 120_000);
    assert.equal(freshValidationTimeout(undefined, 374_999), undefined);
    assert.equal(freshValidationTimeout(undefined, 375_000), 360_000);
});

test("the submission history limit counts empty commits too", (t) => {
    const g = gallery(t);
    const dir = g.checkout("upstream");
    const from = head(dir);
    git(
        dir,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit",
        "--allow-empty",
        "-qm",
        "Prepare submission",
    );
    g.entry(dir, "history-clock");
    const to = commit(dir, "Add an entry");
    assert.doesNotThrow(() => checkPullHistory(dir, from, to, 2));
    assert.throws(() => checkPullHistory(dir, from, to, 1), { reason: "gitLimit" });
});

test("pending entry changes cannot remove a published revocation", (t) => {
    const g = gallery(t);
    const revoked = { commit: template.source.commit, reason: "Do not install" };
    g.change("upstream", (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.revoked = [revoked];
        }),
    );
    const pull = g.pull(24, (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.revoked = [];
        }),
    );
    const plan = syncPulls(g, [pull]);
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "revocation" }]);
    assert.deepEqual(forkIndex(g)[0]!.revoked, [revoked]);
});

test("pending entry updates cannot change an official source repository", (t) => {
    const g = gallery(t);
    const pull = g.pull(45, (dir) => {
        g.entry(dir, "acme-clock", (entry) => {
            entry.source.repo = "fixture/another-clock";
        });
    });
    const plan = syncPulls(g, [pull]);
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "sourceTransfer" }]);
    assert.deepEqual(plan.accepted, []);
});

test("pending entry updates cannot add revocation records", (t) => {
    const g = gallery(t);
    const pull = g.pull(26, (dir) =>
        g.entry(dir, "acme-clock", (entry) => {
            entry.revoked = [{ commit: "f".repeat(40), reason: "Archived version" }];
        }),
    );
    const plan = syncPulls(g, [pull]);
    assert.deepEqual(plan.skipped, [{ number: pull.number, reason: "revocation" }]);
    assert.deepEqual(plan.accepted, []);
});
