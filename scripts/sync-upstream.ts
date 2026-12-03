/** Prepare the same merge tree on independent runners; publish only the tree from the trusted plan. */
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
    accessSync,
    appendFileSync,
    constants,
    mkdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const FORK = "vitalNohj/pi-pocket-extensions";
const REMOTES = {
    fork: `https://github.com/${FORK}.git`,
    upstream: "https://github.com/TannerMidd/pi-pocket-extensions.git",
};
const MAIN = "refs/heads/main";
const CHECKPOINT = ".github/gallery-upstream";
const ENTRY_PATH = /^entries\/[a-z0-9][a-z0-9_-]{1,63}\.json$/;

type Remotes = typeof REMOTES;
type Heads = { base: string; upstream: string };
export type Candidate = Heads & { tree: string };

function objectId(value: string | undefined, description: string): string {
    if (value === undefined || !/^[0-9a-f]{40}$/.test(value)) {
        throw new Error(`Expected a full Git object ID for ${description}.`);
    }

    return value;
}

function gitResult(dir: string, args: string[], env?: NodeJS.ProcessEnv) {
    const result = spawnSync(
        "git",
        ["--no-replace-objects", "-c", "http.followRedirects=false", ...args],
        {
            cwd: dir,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
        },
    );

    if (result.error) throw result.error;
    return result;
}

function gitOutput(result: SpawnSyncReturns<string>, operation: string): string {
    if (result.status !== 0) {
        throw new Error(
            `Git ${operation} failed: ${result.stderr.trim() || result.signal || result.status}.`,
        );
    }

    return result.stdout;
}

function git(dir: string, ...args: string[]): string {
    return gitOutput(gitResult(dir, args), args[0]!);
}

function fetchHead(dir: string, remote: string): string {
    git(dir, "fetch", "--no-tags", "--no-recurse-submodules", remote, MAIN);
    return git(dir, "rev-parse", "--verify", "FETCH_HEAD^{commit}").trim();
}

function contains(dir: string, head: string, ancestor: string): boolean {
    const result = gitResult(dir, ["merge-base", "--is-ancestor", ancestor, head]);
    if (result.status === 1) return false;
    gitOutput(result, "merge-base");
    return true;
}

function catalogPath(path: string): boolean {
    return path === "index.json" || ENTRY_PATH.test(path);
}

function documentationPath(path: string): boolean {
    return (
        path === "README.md" ||
        path === "CONTRIBUTING.md" ||
        (path.startsWith("docs/") &&
            path.endsWith(".md") &&
            !/(^|\/)(AGENTS|CLAUDE)\.md$/i.test(path))
    );
}

function checkPaths(paths: string, description: string) {
    const disallowed = paths.split("\0").filter(
        (path) => path && !catalogPath(path) && !documentationPath(path),
    );
    if (disallowed.length) {
        throw new Error(
            `${description} changes paths outside catalog and documentation: ${JSON.stringify(disallowed)}. Review them by hand.`,
        );
    }
}

/** In a clean checkout at the event SHA, fetch main from both repositories and stage a candidate. */
export function prepareSync(
    dir: string,
    remotes: Remotes,
    eventBase: string,
    expected?: Pick<Candidate, "upstream" | "tree">,
): Heads & { tree?: string } {
    // Candidate source must never overwrite the tools used by the credentialed writer.
    if (resolve(dir) === resolve(REPO)) {
        throw new Error("The candidate checkout must be separate from the trusted sync tools.");
    }
    const base = fetchHead(dir, remotes.fork);
    const upstream = fetchHead(dir, remotes.upstream);
    console.log(`Fork main: ${base}\nUpstream main: ${upstream}`);

    if (base !== eventBase || git(dir, "rev-parse", "HEAD").trim() !== base) {
        throw new Error(`Fork main or checkout changed; expected ${eventBase}. Start a new run.`);
    }
    if (expected && upstream !== expected.upstream) {
        throw new Error(
            `Upstream main changed after planning; expected ${expected.upstream}. Start a new run.`,
        );
    }
    if (git(dir, "status", "--porcelain") !== "") {
        throw new Error("The sync needs a clean checkout of fork main.");
    }

    // Check before the no-op case: a rewind can point at a commit that the fork already contains.
    const checkpoint = objectId(
        git(dir, "show", `${base}:${CHECKPOINT}`).trim(),
        "upstream checkpoint",
    );
    if (!contains(dir, base, checkpoint)) {
        throw new Error(`The upstream checkpoint ${checkpoint} is not in fork main.`);
    }
    if (!contains(dir, upstream, checkpoint)) {
        throw new Error(
            `Upstream history changed: main no longer contains ${checkpoint}. Review the rewrite.`,
        );
    }
    if (contains(dir, base, upstream)) {
        console.log("Fork main already contains upstream main. Nothing to publish.");
        return { base, upstream };
    }

    // Inspect every unaccepted commit, not just the net diff: a revert or later catalog
    // update must not import unreviewed source history. Include merge-commit changes.
    checkPaths(
        git(dir, "log", "--format=", "--name-only", "-z", "--no-renames", "-m", `${base}..${upstream}`),
        "Upstream history",
    );

    const merge = gitResult(dir, [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        base,
        upstream,
    ]);
    const [merged, ...rest] = (
        merge.status === 1 ? merge.stdout : gitOutput(merge, "merge-tree")
    ).split("\0");
    const conflicts = rest.filter(Boolean);
    if (merge.status === 1) {
        if (conflicts.length !== 1 || conflicts[0] !== "index.json") {
            throw new Error(
                `Catalog merge conflict: ${JSON.stringify(conflicts)}. Resolve it by hand.`,
            );
        }
        console.log("Only index.json conflicts. Rebuild it from the merged entries.");
    }
    const mergedTree = objectId(merged, "merged tree");
    checkPaths(
        git(dir, "diff", "--name-only", "-z", "--no-renames", base, mergedTree),
        "Merged tree",
    );
    // The checkpoint is written below; neither it nor its parent may redirect that write.
    const github = git(dir, "ls-tree", mergedTree, "--", ".github");
    const checkpointFile = git(dir, "ls-tree", mergedTree, "--", CHECKPOINT);
    if (
        (github && !github.startsWith("040000 tree ")) ||
        (checkpointFile && !checkpointFile.startsWith("100644 blob "))
    ) {
        throw new Error("The sync checkpoint must be a regular file in a directory.");
    }

    for (const item of git(
        dir,
        "ls-tree",
        "-rz",
        mergedTree,
        "--",
        "entries",
        "index.json",
        "README.md",
        "CONTRIBUTING.md",
        "docs",
    ).split("\0")) {
        if (!item) continue;
        const tab = item.indexOf("\t");
        const path = item.slice(tab + 1);
        if (path.startsWith("docs/") && !documentationPath(path)) continue;
        if (
            !item.startsWith("100644 blob ") ||
            (!catalogPath(path) && !documentationPath(path) && path !== "entries/.gitkeep")
        ) {
            throw new Error(
                `Sync path must be a regular, non-executable file: ${JSON.stringify(path)}.`,
            );
        }
    }

    git(dir, "read-tree", "--reset", "-u", mergedTree);
    mkdirSync(join(dir, "entries"), { recursive: true });
    execFileSync(
        process.execPath,
        [
            join(REPO, "scripts/build-index.ts"),
            "--entries",
            join(dir, "entries"),
            "--out",
            join(dir, "index.json"),
        ],
        { stdio: "inherit" },
    );
    mkdirSync(join(dir, ".github"), { recursive: true });
    writeFileSync(join(dir, CHECKPOINT), `${upstream}\n`);
    git(dir, "add", "--", "index.json", CHECKPOINT);
    const tree = git(dir, "write-tree").trim();

    if (expected && tree !== expected.tree) {
        throw new Error(`Rebuilt tree ${tree} does not match planned tree ${expected.tree}.`);
    }
    console.log(`Candidate tree: ${tree}`);
    return { base, upstream, tree };
}

/** Update only fork main, with both exact commits as parents of the already reproduced tree. */
export function publishSync(
    dir: string,
    fork: string,
    candidate: Candidate,
    token?: string,
): string {
    const { base, upstream, tree } = candidate;
    const commit = git(
        dir,
        "-c",
        "user.name=github-actions[bot]",
        "-c",
        "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit-tree",
        tree,
        "-p",
        base,
        "-p",
        upstream,
        "-m",
        "Sync gallery from upstream",
    ).trim();
    const hooks = join(REPO, ".github/sync-hooks");
    accessSync(join(hooks, "pre-push"), constants.X_OK);
    const args = ["-c", `core.hooksPath=${hooks}`];
    const env: NodeJS.ProcessEnv = { GALLERY_EXPECTED_HEAD: base };

    if (token) {
        // Scope the token to the fixed fork URL, and do not persist it or put it on the command line.
        args.push(`--config-env=http.${fork}.extraheader=GALLERY_AUTH_HEADER`);
        env.GALLERY_AUTH_HEADER = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    }

    // The hook compares the advertised old SHA. Git then checks it on the server and requires a fast-forward.
    args.push("push", "--no-follow-tags", fork, `${commit}:${MAIN}`);
    gitOutput(gitResult(dir, args, env), "push");
    console.log(`Published ${commit} to fork main.`);
    return commit;
}

function run() {
    const mode = process.argv[2];
    if ((mode !== "plan" && mode !== "reproduce" && mode !== "publish") || !process.argv[3]) {
        throw new Error("Use plan, reproduce, or publish with a separate candidate checkout.");
    }
    if (process.env.GITHUB_REPOSITORY !== FORK || process.env.GITHUB_REF !== MAIN) {
        throw new Error(`The sync runs only on ${FORK} main.`);
    }

    const base = objectId(process.env.GITHUB_SHA, "workflow base");
    const expected =
        mode === "plan"
            ? undefined
            : {
                  upstream: objectId(process.env.GALLERY_UPSTREAM, "planned upstream"),
                  tree: objectId(process.env.GALLERY_TREE, "planned tree"),
              };
    const dir = resolve(process.argv[3]);
    const { upstream, tree } = prepareSync(dir, REMOTES, base, expected);

    if (mode === "plan") {
        const output = process.env.GITHUB_OUTPUT!;
        appendFileSync(output, `base=${base}\nupstream=${upstream}\ntree=${tree ?? ""}\n`);
        if (tree) {
            const workflow = readFileSync(join(REPO, ".github/workflows/validate.yml"), "utf8");
            const ref = /^ {4}POCKET_REF: (v\d+\.\d+\.\d+)[ \t]*(?:#.*)?$/m.exec(workflow)?.[1];
            if (!ref) throw new Error("Expected a pinned POCKET_REF release in validate.yml.");
            appendFileSync(output, `pocket_ref=${ref}\n`);
        }
        return;
    }

    if (!tree) throw new Error("The plan had a tree, but there is nothing to publish now.");
    if (mode === "publish") {
        const token = process.env.GITHUB_TOKEN;
        if (!token) throw new Error("The publish step needs its GitHub token.");
        publishSync(dir, REMOTES.fork, { base, upstream, tree }, token);
    }
}

if (import.meta.main) {
    try {
        run();
    } catch (error) {
        console.error(`Sync refused: ${(error as Error).message}`);
        process.exitCode = 1;
    }
}
