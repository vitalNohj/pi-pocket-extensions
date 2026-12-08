/** Merge upstream main, then rebuild the catalog overlay from its current open pull requests. */
import { isUtf8 } from "node:buffer";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
    accessSync,
    appendFileSync,
    constants,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    FORK,
    UPSTREAM,
    findVerdictRun,
    listOpenPulls,
    objectId,
    parsePulls,
    parseSkips,
    pullUrl,
    reportSkips,
    type Pull,
    type Skip,
} from "./sync-github.ts";
import {
    VERDICT_ARTIFACT,
    validationMemo,
    type FetchPriority,
    type ValidationResult,
} from "./sync-verdicts.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const REMOTES = {
    fork: `https://github.com/${FORK}.git`,
    upstream: `https://github.com/${UPSTREAM}.git`,
};
const MAIN = "refs/heads/main";
const CHECKPOINT = ".github/gallery-upstream";
const OVERLAY = ".github/gallery-pulls.json";
export const OVERLAY_MAX_BYTES = 4 * 1024 * 1024;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const PULL_OBJECT_MAX_BYTES = 16 * 1024 * 1024;
const PULL_FETCH_SECONDS = 20;
const PULL_FETCH_CLEANUP_SECONDS = 2;
const VALIDATE_FETCH_BUDGET_MS = 150_000;
const PUBLISH_FETCH_BUDGET_MS = 240_000;
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" };
const GIT_OPTIONS = [
    "--no-replace-objects",
    "--literal-pathspecs",
    "-c",
    "http.followRedirects=false",
];
const REGULAR_BLOB = /^100644 blob ([0-9a-f]{40})\t/;
const ENTRY_PATH = /^entries\/[a-z0-9][a-z0-9_-]{1,63}\.json$/;
const VALIDATION_BUDGET_MS = 12 * 60_000;
const BASELINE_TIMEOUT_MS = 360_000;
const PULL_TIMEOUT_MS = 120_000;
const METADATA_TIMEOUT_MS = 15_000;
const CONTAINER_CLEANUP_MS = 15_000;
const METADATA_RESERVE_MS = 60_000;
const PULL_COMMIT_LIMIT = 256;
const BOT = [
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
];

export const VALIDATOR_IMAGE =
    "node:24.21.0-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0";

type Remotes = typeof REMOTES;
type Heads = { base: string; upstream: string };
export type Candidate = Heads & { tree: string };
type SyncState = Heads & {
    pulls: Pull[];
    accepted: Pull[];
    skipped: Skip[];
    tree?: string;
    validator?: string;
};
type Expected = { upstream: string; tree?: string };
type Validation = (dir: string, only?: string[]) => ValidationResult;
type FetchObjects = (wants: string[], blobs?: boolean) => string | undefined;
type PrivateFetch = { dir: string; env: NodeJS.ProcessEnv; objects: string; alternates: string };
type PullSync = {
    open: Pull[];
    validator: string;
    fetchBudgetMs?: number;
    fetchPackMaxBytes?: number;
    fetchClock?: () => number;
    fetchCursor?: number;
    fetchPriorities?: FetchPriority[];
} & ({ validate: Validation } | { replay: true });
type SyncResult = Heads & {
    tree?: string;
    accepted?: Pull[];
    skipped?: Skip[];
    fetchCursor?: number;
    fetchPriorities?: FetchPriority[];
};
type OverlayHeader = { format: 1; pulls: Pull[]; validator?: string; deleted?: string[] };
// Store the exact preimage, not just its object ID: a merged Markdown blob may not be in history.
type OverlayPath = { path: string; before: string | null; after: string | null };
type SizedPath = { record: OverlayPath; size: number };

class Refusal extends Error {
    readonly reason: Skip["reason"];
    constructor(reason: Skip["reason"], detail: string) {
        super(detail);
        this.reason = reason;
    }
}

function pullRefusal(error: unknown): Refusal | undefined {
    if (error instanceof Refusal) return error;
    if ((error as NodeJS.ErrnoException)?.code === "ENOBUFS") {
        return new Refusal("gitLimit", "Git output exceeds the size limit for automatic review.");
    }
}

function gitResult(dir: string, args: string[], env = process.env, input?: string | Buffer) {
    const result = spawnSync("git", [...GIT_OPTIONS, ...args], {
        cwd: dir,
        env: { ...env, ...GIT_ENV },
        input,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER,
    });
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

function gitBytes(dir: string, ...args: string[]): Buffer {
    return execFileSync("git", [...GIT_OPTIONS, ...args], {
        cwd: dir,
        env: { ...process.env, ...GIT_ENV },
        maxBuffer: GIT_MAX_BUFFER,
    });
}

function gitRecords(dir: string, ...args: string[]): string[] {
    const bytes = gitBytes(dir, ...args);
    // Never record a lossy path. Git's NUL-delimited output contains the raw bytes.
    if (!isUtf8(bytes)) throw new Refusal("scope", "A Git path is not valid UTF-8.");
    return bytes.toString("utf8").split("\0").filter(Boolean);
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

function checkPaths(paths: string[], description: string) {
    const disallowed = paths.filter((path) => !catalogPath(path) && !documentationPath(path));
    if (disallowed.length) {
        throw new Refusal(
            "scope",
            `${description} changes paths outside catalog and documentation: ${JSON.stringify(disallowed)}. Review them by hand.`,
        );
    }
}

export function checkPullPaths(paths: string[]) {
    checkPaths(paths, "Pull request");
    // Git checks out relative to the worktree root. Linux allows 255 bytes per component
    // and 4096 bytes per path including the NUL.
    for (const path of paths) {
        if (
            Buffer.byteLength(path) > 4095 ||
            path.split("/").some((component) => Buffer.byteLength(component) > 255)
        ) {
            throw new Refusal("scope", "A checkout path is too long for the Linux runner.");
        }
    }
}

function changedPaths(dir: string, from: string, to: string, ...paths: string[]): string[] {
    return gitRecords(dir, "diff", "--name-only", "-z", "--no-renames", from, to, "--", ...paths);
}

function checkHistory(dir: string, from: string, to: string, description: string) {
    // A reverted source edit still requires review. Inspect every new commit including merges.
    const paths = gitRecords(
        dir,
        "log",
        "--format=",
        "--name-only",
        "-z",
        "--no-renames",
        "-m",
        `${from}..${to}`,
    );
    checkPaths(paths, description);
}

export function checkPullHistory(dir: string, from: string, to: string, limit = PULL_COMMIT_LIMIT) {
    // Count at most one past the limit, including empty commits. Never inspect a partial history.
    const commits = Number(
        git(dir, "rev-list", "--count", `--max-count=${limit + 1}`, `${from}..${to}`).trim(),
    );
    if (commits > limit) {
        throw new Refusal("gitLimit", `The pull request contains more than ${limit} commits.`);
    }
    checkHistory(dir, from, to, "Pull request history");
}

function treeRecord(dir: string, tree: string, path: string): string {
    return git(dir, "ls-tree", "-z", tree, "--", path);
}

function fileId(dir: string, tree: string, path: string): string | null {
    const record = treeRecord(dir, tree, path);
    if (!record) return null;
    const oid = REGULAR_BLOB.exec(record)?.[1];
    if (!oid) {
        throw new Refusal(
            "scope",
            `Sync path must be a regular, non-executable file: ${JSON.stringify(path)}.`,
        );
    }
    return oid;
}

function checkModes(dir: string, tree: string) {
    // The sync writes these files itself. Neither they nor their parent may redirect a write.
    const github = git(dir, "ls-tree", tree, "--", ".github");
    if (github && !github.startsWith("040000 tree ")) {
        throw new Error("The sync checkpoint must be a regular file in a directory.");
    }
    fileId(dir, tree, CHECKPOINT);
    fileId(dir, tree, OVERLAY);
    const files = gitBytes(
        dir,
        "ls-tree",
        "-rz",
        tree,
        "--",
        "entries",
        "index.json",
        "README.md",
        "CONTRIBUTING.md",
        "docs",
    );
    for (let start = 0; start < files.length;) {
        const end = files.indexOf(0, start);
        if (end === -1) throw new Error("Git returned an unterminated tree record.");
        const item = files.subarray(start, end);
        start = end + 1;
        const tab = item.indexOf(9);
        const pathBytes = item.subarray(tab + 1);
        // The Markdown filter uses ASCII. Ignore out-of-scope docs without decoding their names.
        const pathForScope = pathBytes.toString("latin1");
        if (pathForScope.startsWith("docs/") && !documentationPath(pathForScope)) continue;
        if (!isUtf8(pathBytes)) throw new Refusal("scope", "A Git path is not valid UTF-8.");
        const path = pathBytes.toString("utf8");
        if (
            !REGULAR_BLOB.test(item.subarray(0, tab + 1).toString("ascii")) ||
            (!catalogPath(path) && !documentationPath(path) && path !== "entries/.gitkeep")
        ) {
            throw new Refusal(
                "scope",
                `Sync path must be a regular, non-executable file: ${JSON.stringify(path)}.`,
            );
        }
    }
}

/** Edit a tree without touching the working copy or its index. */
function editTree(dir: string, tree: string, changes: [string, string | null][]): string {
    if (!changes.length) return git(dir, "rev-parse", `${tree}^{tree}`).trim();
    const scratch = mkdtempSync(join(tmpdir(), "gallery-index-"));
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };
    try {
        gitOutput(gitResult(dir, ["read-tree", tree], env), "read-tree");
        const input = changes
            .map(([path, oid]) => `${oid ? `100644 ${oid}` : `0 ${"0".repeat(40)}`}\t${path}\0`)
            .join("");
        gitOutput(
            gitResult(dir, ["update-index", "-z", "--index-info"], env, input),
            "update-index",
        );
        return gitOutput(gitResult(dir, ["write-tree"], env), "write-tree").trim();
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

function hashBlob(dir: string, bytes: Buffer): string {
    return gitOutput(
        gitResult(dir, ["hash-object", "-w", "--stdin"], undefined, bytes),
        "hash-object",
    ).trim();
}

function overlayDelta(
    dir: string,
    baseline: string,
    tree: string,
    changes: string[],
    paths: Map<string, SizedPath>,
    size: number,
    header: OverlayHeader,
) {
    const limit = () =>
        new Refusal("overlaySize", "The rollback record would exceed its size limit.");
    // The envelope has empty paths. Each record counts one extra byte for a separator.
    const envelope = Buffer.byteLength(JSON.stringify({ ...header, paths: [] })) + 1;
    const edits = new Map<string, SizedPath | null>();
    // Remove all changed paths from the size first; the order of replacements must not matter.
    for (const path of changes) size -= paths.get(path)?.size ?? 0;
    for (const path of changes) {
        // Check both modes. A file/directory replacement cannot be undone with a file record.
        const oid = fileId(dir, baseline, path);
        const after = fileId(dir, tree, path);
        const old = paths.get(path);
        if (oid === after) {
            edits.set(path, null);
            continue;
        }
        let before = old?.record.before ?? null;
        if (!old && oid) {
            if (Number(git(dir, "cat-file", "-s", oid).trim()) > OVERLAY_MAX_BYTES) throw limit();
            before = gitBytes(dir, "cat-file", "blob", oid).toString("base64");
        }
        const record = { path, before, after };
        const bytes = Buffer.byteLength(JSON.stringify(record)) + 1;
        size += bytes;
        if (envelope + size > OVERLAY_MAX_BYTES) throw limit();
        edits.set(path, { record, size: bytes });
    }
    if (size && envelope + size > OVERLAY_MAX_BYTES) throw limit();
    return { edits, size };
}

function validatorId(value: unknown): string {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
        throw new Error("Expected a validator fingerprint.");
    }
    return value;
}

function withoutOverlay(dir: string, base: string) {
    const metadata = fileId(dir, base, OVERLAY);
    const deleted = new Set<string>();
    if (!metadata)
        return {
            tree: git(dir, "rev-parse", `${base}^{tree}`).trim(),
            mirrored: [] as Pull[],
            validator: undefined,
            deleted,
            metadata,
        };
    const overlay = JSON.parse(gitBytes(dir, "cat-file", "blob", metadata).toString("utf8"));
    if (overlay.format !== 1 || !Array.isArray(overlay.paths))
        throw new Error("Invalid gallery overlay.");
    const validator = overlay.validator === undefined ? undefined : validatorId(overlay.validator);
    const changes: [string, string | null][] = [[OVERLAY, null]];
    if (overlay.deleted !== undefined) {
        if (
            !Array.isArray(overlay.deleted) ||
            !overlay.deleted.every(
                (path: unknown) =>
                    typeof path === "string" &&
                    !path.includes("\0") &&
                    (ENTRY_PATH.test(path) || documentationPath(path)),
            )
        ) {
            throw new Error("Invalid fork deletions in the gallery overlay.");
        }
        for (const path of overlay.deleted) deleted.add(path);
    }
    const seen = new Set<string>();
    for (const { path, before, after } of overlay.paths as OverlayPath[]) {
        if (
            typeof path !== "string" ||
            (!ENTRY_PATH.test(path) && !documentationPath(path)) ||
            path.includes("\0") ||
            seen.has(path) ||
            (before !== null && typeof before !== "string")
        ) {
            throw new Error("Invalid path or preimage in the gallery overlay.");
        }
        seen.add(path);
        const previous = after === null ? null : objectId(after, "overlay blob");
        // An edit made on the fork after publication takes ownership of this path.
        const record = treeRecord(dir, base, path);
        if (previous && !record) deleted.add(path);
        if (previous === null ? !!record : REGULAR_BLOB.exec(record)?.[1] !== previous) continue;
        if (before !== null) {
            const folders = path.split("/").slice(0, -1);
            if (
                folders.some((_, i) => {
                    const parent = treeRecord(dir, base, folders.slice(0, i + 1).join("/"));
                    return parent && !parent.startsWith("040000 tree ");
                })
            )
                continue; // The fork put a file where a restored parent directory would be.
        }
        changes.push([path, before === null ? null : hashBlob(dir, Buffer.from(before, "base64"))]);
    }
    return {
        tree: editTree(dir, base, changes),
        mirrored: parsePulls(overlay.pulls),
        validator,
        deleted,
        metadata,
    };
}

function fetchHeads(dir: string, remotes: Remotes, eventBase: string, expected?: Expected) {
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
    // Check before the no-op case: a rewind can point at a commit the fork already contains.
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
    return { base, upstream, checkpoint };
}

function mergeTree(dir: string, ours: string, theirs: string, base?: string): string {
    const result = gitResult(dir, [
        ...(base ? ["-c", "merge.renames=false"] : []),
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        ...(base ? [`--merge-base=${base}`] : []),
        ours,
        theirs,
    ]);
    const [tree, ...rest] = (
        result.status === 1 ? result.stdout : gitOutput(result, "merge-tree")
    ).split("\0");
    const conflicts = rest.filter(Boolean);
    if (result.status === 1) {
        if (conflicts.length !== 1 || conflicts[0] !== "index.json") {
            throw new Refusal(
                "conflict",
                `Catalog merge conflict: ${JSON.stringify(conflicts)}. Resolve it by hand.`,
            );
        }
        console.log("Only index.json conflicts. Rebuild it from the merged entries.");
    }
    return objectId(tree, "merged tree");
}

function mergeMain(dir: string, { base, upstream }: Heads, clean: string): string {
    checkHistory(dir, base, upstream, "Upstream history");
    // Give the stripped tree the fork's ancestry so Git still finds the normal upstream merge base.
    const fork =
        git(dir, "rev-parse", `${base}^{tree}`).trim() === clean
            ? base
            : git(
                  dir,
                  ...BOT,
                  "commit-tree",
                  clean,
                  "-p",
                  base,
                  "-m",
                  "Unoverlay gallery for merge",
              ).trim();
    const tree = mergeTree(dir, fork, upstream);
    checkPaths(changedPaths(dir, clean, tree), "Merged tree");
    return tree;
}

function adoptFetchPacks(from: string, to: string) {
    const names = readdirSync(from).filter((name) =>
        /^pack-[a-f0-9]{40}\.(pack|idx|promisor|rev)$/.test(name),
    );
    // The index exposes the pack to Git readers. Publish it after the pack and promisor marker.
    names.sort((a, b) => Number(a.endsWith(".idx")) - Number(b.endsWith(".idx")));
    mkdirSync(to, { recursive: true });
    for (const name of names) {
        try {
            linkSync(join(from, name), join(to, name));
        } catch (error) {
            // Another fetch can have installed the same content-addressed pack already.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
    }
}

function checkFetchResult(result: SpawnSyncReturns<string>, packDir: string, maxBytes: number) {
    if (result.status === 0) return;
    // fetch-pack can report a generic indexer error after SIGXFSZ. Check only this fetch's
    // own partial pack or index to distinguish a hard limit without parsing stderr.
    const hitLimit = readdirSync(packDir).some(
        (name) =>
            /^tmp_(pack|idx|rev)_[a-z0-9]+$/i.test(name) &&
            statSync(join(packDir, name)).size >= maxBytes,
    );
    if (
        hitLimit ||
        result.signal === "SIGXFSZ" ||
        result.status === 128 + osConstants.signals.SIGXFSZ
    ) {
        throw new Refusal("packLimit", "The Git fetch pack exceeds its size limit.");
    }
    if (result.error) throw result.error;
    // timeout/prlimit could not start Git; this is a runner failure, not a submission refusal.
    if (result.status !== null && result.status >= 125 && result.status <= 127) {
        gitOutput(result, "fetch setup");
    }
    const detail = result.stderr.trim().slice(0, 400) || result.signal || result.status;
    throw new Refusal(
        "fetch",
        `The pinned objects could not be fetched within the sync limits (${JSON.stringify(detail)}).`,
    );
}

function copyFetchHttpConfig(dir: string, to: NodeJS.ProcessEnv) {
    // Carry the runner's proxy and TLS peer policy, not headers, client keys, or URL rewrites.
    // Git reads the layers in order and keeps the original case of URL scopes.
    const keys = [
        "proxy",
        "proxyauthmethod",
        "proxysslcainfo",
        "pinnedpubkey",
        "schannelcheckrevoke",
        "schannelusesslcainfo",
        "sslbackend",
        "sslcainfo",
        "sslcapath",
        "sslcipherlist",
        "sslverify",
        "sslversion",
    ];
    const from = { ...process.env };
    delete from.GIT_CONFIG; // This variable overrides the config CLI, but not the fetch command.
    const result = gitResult(
        dir,
        ["config", "--includes", "--null", "--get-regexp", `^http(\\..+)?\\.(${keys.join("|")})$`],
        from,
    );
    if (result.status === 1 && !result.stdout && !result.stderr) return; // No matching key.
    const entries = gitOutput(result, "config").split("\0").filter(Boolean);
    for (const [i, record] of entries.entries()) {
        const newline = record.indexOf("\n");
        to[`GIT_CONFIG_KEY_${i}`] = newline === -1 ? record : record.slice(0, newline);
        // Git represents a key without a value (such as a bare sslVerify) without a separator.
        to[`GIT_CONFIG_VALUE_${i}`] = newline === -1 ? "true" : record.slice(newline + 1);
    }
    if (entries.length) to.GIT_CONFIG_COUNT = String(entries.length);
}

function privateFetchContext(dir: string): PrivateFetch {
    const env = { ...process.env };
    // Git lists the variables that would otherwise redirect commands to the caller's repository.
    for (const name of git(dir, "rev-parse", "--local-env-vars").trim().split("\n")) {
        delete env[name];
    }
    for (const name of Object.keys(env)) {
        if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) delete env[name];
    }
    copyFetchHttpConfig(dir, env);
    const objects = git(
        dir,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects",
    ).replace(/\n$/, "");
    const lookup = [objects];
    if (process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES) {
        // Ask Git to resolve relative paths and C-style quoting under the candidate's own settings.
        const prefix = "alternate: ";
        for (const line of git(dir, "count-objects", "-v").split("\n")) {
            if (line.startsWith(prefix)) lookup.push(line.slice(prefix.length));
        }
    }
    return { dir, env, objects, alternates: `${lookup.join("\n")}\n` };
}

function fetchPullPack(
    { dir, env, objects, alternates }: PrivateFetch,
    remote: string,
    upstream: string,
    wants: string[],
    blobs = false,
    maxBytes = PULL_OBJECT_MAX_BYTES,
) {
    // Use private Git metadata and objects, without a checkout. Read candidate objects via
    // alternates, and keep partial packs and FETCH_HEAD out of the shared store.
    const scratch = mkdtempSync(join(objects, "gallery-fetch-"));
    const packDir = join(scratch, "objects/pack");
    // Select the private repository explicitly. Keep the candidate's working directory so
    // relative proxy CA and TLS pin filenames resolve as they do for the main fetch.
    const gitDir = `--git-dir=${scratch}`;
    const scratchGit = (...args: string[]) =>
        gitOutput(gitResult(dir, [gitDir, ...args], env), args[0]!);
    try {
        scratchGit("init", "--bare", "--object-format=sha1", "--template=", "--quiet");
        writeFileSync(join(scratch, "objects/info/alternates"), alternates);
        if (!blobs) scratchGit("update-ref", "refs/heads/main", upstream);
        // Keep the response packed, and bound the transport and indexer process group.
        const result = spawnSync(
            "timeout",
            [
                `--kill-after=${PULL_FETCH_CLEANUP_SECONDS}s`,
                `${PULL_FETCH_SECONDS}s`,
                "prlimit",
                `--fsize=${maxBytes}`,
                "--as=1073741824",
                "--",
                "git",
                ...GIT_OPTIONS,
                gitDir,
                "-c",
                "fetch.unpackLimit=1",
                "-c",
                "pack.threads=1",
                "-c",
                `remote.gallery-pulls.url=${remote}`,
                "-c",
                "remote.gallery-pulls.promisor=true",
                ...(blobs ? ["-c", "fetch.negotiationAlgorithm=noop"] : []),
                "fetch",
                "--filter=blob:none",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-auto-maintenance",
                ...(blobs ? ["--no-write-fetch-head"] : []),
                "--no-progress",
                "gallery-pulls",
                ...wants,
            ],
            {
                cwd: dir,
                env: { ...env, ...GIT_ENV },
                encoding: "utf8",
                maxBuffer: GIT_MAX_BUFFER,
            },
        );
        checkFetchResult(result, packDir, maxBytes);
        const head = blobs
            ? undefined
            : scratchGit("rev-parse", "--verify", "FETCH_HEAD^{commit}").trim();
        adoptFetchPacks(packDir, join(objects, "pack"));
        return head;
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

function pullFetcher(
    dir: string,
    remote: string,
    upstream: string,
    budgetMs: number,
    clock = () => performance.now(),
    maxBytes = PULL_OBJECT_MAX_BYTES,
): FetchObjects {
    // Charge both filtered head fetches and file fetches, but not local checks or validation.
    // The writer gets extra time to replay the validated subset on a different runner.
    let remaining = budgetMs;
    let context: PrivateFetch | undefined;
    const maxFetchMs = (PULL_FETCH_SECONDS + PULL_FETCH_CLEANUP_SECONDS) * 1000;
    return (wants, blobs) => {
        if (remaining < maxFetchMs) {
            throw new Refusal("fetchDeferred", "The run reached its Git fetch time budget.");
        }
        const started = clock();
        try {
            context ??= privateFetchContext(dir);
            return fetchPullPack(context, remote, upstream, wants, blobs, maxBytes);
        } finally {
            remaining -= clock() - started;
        }
    };
}

function fetchPullHead(fetchObjects: FetchObjects, { number, head }: Pull) {
    if (fetchObjects([`refs/pull/${number}/head`]) !== head) {
        throw new Error(`${pullUrl(number)} changed after planning. Start a new run.`);
    }
}

function missingPullBlobs(dir: string, blobs: string[]): string[] {
    if (!blobs.length) return [];
    const records = gitOutput(
        gitResult(
            dir,
            ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
            undefined,
            `${blobs.join("\n")}\n`,
        ),
        "cat-file",
    );
    let size = 0;
    const missing = new Set<string>();
    for (const record of records.trimEnd().split("\n")) {
        const [oid, type, bytes] = record.split(" ");
        if (type === "missing") {
            missing.add(objectId(oid, "missing pull request blob"));
        } else if (type !== "blob") {
            throw new Refusal("scope", "A changed file does not point to a Git blob.");
        } else if ((size += Number(bytes)) > PULL_OBJECT_MAX_BYTES) {
            throw new Refusal("gitLimit", "The changed files exceed the sync's content limit.");
        }
    }
    return [...missing];
}

function entryPolicy(dir: string, tree: string, path: string) {
    const oid = fileId(dir, tree, path);
    if (!oid) return { sourceRepo: undefined, revocations: new Map<string, string>() };
    try {
        const entry = JSON.parse(gitBytes(dir, "cat-file", "blob", oid).toString("utf8"));
        const repo = entry?.source?.repo;
        return {
            sourceRepo: typeof repo === "string" ? repo.toLowerCase() : undefined,
            revocations: new Map<string, string>(
                Array.isArray(entry?.revoked)
                    ? entry.revoked.map(
                          ({ commit, reason }: { commit: string; reason: string }) => [
                              commit,
                              reason,
                          ],
                      )
                    : [],
            ),
        };
    } catch {
        throw new Refusal("validation", `Cannot read the entry at ${path}.`);
    }
}

function inspectPull(
    dir: string,
    fetchObjects: FetchObjects,
    upstream: string,
    head: string,
    forkEntries: Set<string>,
    forkDeletes: Set<string>,
) {
    const result = gitResult(dir, ["merge-base", "--all", upstream, head]);
    const ancestor = result.stdout.trim();
    if (result.status === 1 || (result.status === 0 && ancestor.includes("\n"))) {
        throw new Refusal(
            "conflict",
            "The pull request does not have a single merge base with upstream main.",
        );
    }
    gitOutput(result, "merge-base");
    checkPullHistory(dir, ancestor, head);
    const paths = changedPaths(dir, ancestor, head);
    if (paths.length > 256)
        throw new Refusal("scope", "The pull request changes more than 256 paths.");
    checkPullPaths(paths);
    if (!paths.some((path) => ENTRY_PATH.test(path))) {
        if (paths.some(documentationPath)) {
            throw new Refusal(
                "entryRequired",
                "Pending Markdown changes must accompany a catalog entry change.",
            );
        }
        return;
    }
    const blobs: string[] = [];
    for (const path of paths) {
        const blob = fileId(dir, head, path);
        if (forkEntries.has(path) || (blob && forkDeletes.has(path))) {
            throw new Refusal("fork", `The fork owns ${path}.`);
        }
        if (ENTRY_PATH.test(path) && !blob) {
            throw new Refusal("removal", `The pull request deletes ${path}.`);
        }
        if (blob) blobs.push(blob);
    }
    // The ancestor and current tree are local. Fetch only the missing, in-scope head blobs.
    const missing = missingPullBlobs(dir, blobs);
    if (missing.length) {
        fetchObjects(missing, true);
        if (missingPullBlobs(dir, blobs).length) {
            throw new Refusal("fetch", "The upstream pack did not contain the requested files.");
        }
    }
    return ancestor;
}

function mergePull(dir: string, tree: string, head: string, ancestor: string) {
    const merged = mergeTree(dir, tree, head, ancestor);
    const changes = changedPaths(dir, tree, merged);
    checkPaths(changes, "Merged pull request");
    const changedEntries = changes.filter((path) => ENTRY_PATH.test(path));
    if (!changedEntries.length) return;
    for (const path of changedEntries) {
        const before = entryPolicy(dir, tree, path);
        const after = entryPolicy(dir, merged, path);
        if (before.sourceRepo && before.sourceRepo !== after.sourceRepo) {
            throw new Refusal(
                "sourceTransfer",
                `The pull request changes the source repository in ${path}.`,
            );
        }
        if (
            before.revocations.size !== after.revocations.size ||
            [...before.revocations].some(([id, reason]) => after.revocations.get(id) !== reason)
        ) {
            throw new Refusal("revocation", `The pull request changes revocations in ${path}.`);
        }
    }
    const only = changedEntries.map((path) => path.slice(8, -5));
    return {
        only,
        changes: changes.filter((path) => path !== "index.json"),
        tree: editTree(dir, merged, [["index.json", fileId(dir, tree, "index.json")]]),
    };
}

/** In a clean checkout at the event SHA, build the main merge and try the open submissions in order. */
export function prepareSync(
    dir: string,
    remotes: Remotes,
    eventBase: string,
    expected?: Expected,
    pullSync?: PullSync,
): SyncResult {
    const heads = fetchHeads(dir, remotes, eventBase, expected);
    const { base, upstream, checkpoint } = heads;
    const baseTree = git(dir, "rev-parse", `${base}^{tree}`).trim();
    const {
        tree: clean,
        mirrored,
        validator: previousValidator,
        deleted,
        metadata: publishedOverlay,
    } = withoutOverlay(dir, base);
    const previouslyMirrored = new Map(mirrored.map(({ number, head }) => [number, head]));
    const newMain = !contains(dir, base, upstream);
    const baseline = newMain ? mergeMain(dir, heads, clean) : clean;
    const open = [...(pullSync?.open ?? [])].sort((a, b) => a.number - b.number);
    const plannedHeads = new Map(open.map(({ number, head }) => [number, head]));
    // A deferred recheck must not hold official updates, closures, or changed heads back.
    const canHold =
        !newMain && mirrored.every(({ number, head }) => plannedHeads.get(number) === head);
    const fetchObjects = pullFetcher(
        dir,
        remotes.upstream,
        upstream,
        pullSync?.fetchBudgetMs ??
            (pullSync && "replay" in pullSync ? PUBLISH_FETCH_BUDGET_MS : VALIDATE_FETCH_BUDGET_MS),
        pullSync?.fetchClock,
        pullSync?.fetchPackMaxBytes,
    );
    const accepted: Pull[] = [];
    const skipped: Skip[] = [];
    const fetchPriorities: FetchPriority[] = [];
    const results: Pick<SyncResult, "accepted" | "skipped" | "fetchCursor" | "fetchPriorities"> =
        pullSync ? { accepted, skipped, fetchPriorities } : {};
    if (baseline === baseTree && !newMain && !open.length) {
        return { base, upstream, ...results };
    }

    checkModes(dir, baseline);
    if (pullSync && "validate" in pullSync) {
        git(dir, "read-tree", "--reset", "-u", baseline);
        mkdirSync(join(dir, "entries"), { recursive: true });
        if (pullSync.validate(dir) !== true)
            throw new Error("The catalog from upstream main and the fork failed validation.");
    }
    const forkEntries = new Set(
        changedPaths(dir, newMain ? checkpoint : upstream, clean, "entries").filter((path) =>
            ENTRY_PATH.test(path),
        ),
    );
    const keepDeleted = [...deleted].filter((path) => !treeRecord(dir, baseline, path)).sort();
    const forkDeletes = new Set(keepDeleted);
    // Rotate only the fetch queue. Resolve merge conflicts in the original pull-number order.
    const cursor = pullSync?.fetchCursor ?? 0;
    const start = Math.max(
        0,
        open.findIndex(({ number }) => number >= cursor),
    );
    const prepared = new Map<number, string | Refusal>();
    for (const pull of [...open.slice(start), ...open.slice(0, start)]) {
        try {
            fetchPullHead(fetchObjects, pull);
            const ancestor = inspectPull(
                dir,
                fetchObjects,
                upstream,
                pull.head,
                forkEntries,
                forkDeletes,
            );
            if (ancestor) prepared.set(pull.number, ancestor);
        } catch (error) {
            const refusal = pullRefusal(error);
            if (!refusal || (pullSync && "replay" in pullSync)) throw error;
            prepared.set(pull.number, refusal);
            if (refusal.reason === "fetchDeferred") results.fetchCursor ??= pull.number;
        }
    }
    const header = (pulls: Pull[]): OverlayHeader => ({
        format: 1,
        pulls,
        validator: pulls.length ? pullSync?.validator : undefined,
        deleted: keepDeleted.length ? keepDeleted : undefined,
    });
    const previousPriorities = new Map(
        pullSync?.fetchPriorities?.map((item) => [item.number, item]),
    );
    // A planning artifact alone does not prove publication. Match it to the overlay on fork main.
    const wasPublished = (prior: FetchPriority) =>
        prior.published === true ||
        (prior.overlay === publishedOverlay && previouslyMirrored.get(prior.number) === prior.head);
    const reservedPaths = new Set<string>();
    let tree = baseline;
    const overlayPaths = new Map<string, SizedPath>();
    let overlaySize = 0;
    let holdPublication = false;
    for (const pull of open) {
        const item = prepared.get(pull.number);
        if (!item) continue;
        const url = pullUrl(pull.number);
        try {
            if (item instanceof Refusal) {
                const prior = previousPriorities.get(pull.number);
                // Keep conflict priority for an unchanged, validated head until it can be checked.
                // Do not reserve any path against official main or restore unverified files.
                if (
                    item.reason === "fetchDeferred" &&
                    prior?.head === pull.head &&
                    wasPublished(prior)
                ) {
                    for (const path of prior.paths) reservedPaths.add(path);
                    fetchPriorities.push({ ...prior, published: true });
                }
                throw item;
            }
            const merged = mergePull(dir, tree, pull.head, item);
            if (!merged) continue;
            if (merged.changes.some((path) => reservedPaths.has(path))) {
                throw new Refusal(
                    "priorityDeferred",
                    "An earlier deferred submission touches the same files.",
                );
            }
            const delta = overlayDelta(
                dir,
                baseline,
                merged.tree,
                merged.changes,
                overlayPaths,
                overlaySize,
                header([...accepted, pull]),
            );
            if (pullSync && "validate" in pullSync) {
                git(dir, "read-tree", "--reset", "-u", merged.tree);
                const verdict = pullSync.validate(dir, merged.only);
                if (verdict === "deferred") {
                    // Keep a previously validated copy, but only byte-for-byte and only if the new
                    // combined catalog still passes metadata checks. New files need a load test.
                    const unchanged =
                        previousValidator === pullSync.validator &&
                        previouslyMirrored.get(pull.number) === pull.head &&
                        merged.changes.every(
                            (path) =>
                                treeRecord(dir, merged.tree, path) === treeRecord(dir, base, path),
                        );
                    if (!unchanged || pullSync.validate(dir, []) !== true) {
                        throw new Refusal(
                            "deferred",
                            "The run reached its pull request validation time budget.",
                        );
                    }
                    console.log(
                        `Keep the already published version of ${url}; its load recheck was deferred.`,
                    );
                    skipped.push({ number: pull.number, reason: "retained" });
                } else if (!verdict) {
                    throw new Refusal(
                        "validation",
                        "The fork's entry validator refused the change.",
                    );
                }
            }
            tree = merged.tree;
            for (const [path, update] of delta.edits) {
                if (update) overlayPaths.set(path, update);
                else overlayPaths.delete(path);
            }
            overlaySize = delta.size;
            accepted.push(pull);
            fetchPriorities.push({ ...pull, paths: merged.changes });
            console.log(`Accepted ${url} at ${pull.head}.`);
        } catch (error) {
            const refusal = pullRefusal(error);
            if (!refusal || (pullSync && "replay" in pullSync)) throw error;
            console.log(`Skipped ${url}: ${refusal.message}`);
            skipped.push({ number: pull.number, reason: refusal.reason });
            if (
                canHold &&
                refusal.reason === "deferred" &&
                previouslyMirrored.get(pull.number) === pull.head
            ) {
                holdPublication = true;
            }
        }
    }

    // An incomplete check can preserve the old catalog only if none of its heads were rejected.
    const rejectedMirrored = skipped.some(
        ({ number, reason }) =>
            previouslyMirrored.has(number) &&
            reason !== "deferred" &&
            reason !== "retained" &&
            reason !== "fetch" &&
            reason !== "fetchDeferred" &&
            reason !== "priorityDeferred",
    );
    if (holdPublication && !rejectedMirrored) {
        console.log("Keep the last published catalog: an unchanged mirrored head was deferred.");
        for (const { number, head } of accepted) {
            if (previouslyMirrored.get(number) !== head) {
                skipped.push({ number, reason: "publicationDeferred" });
            }
        }
        skipped.sort((a, b) => a.number - b.number);
        accepted.length = 0;
        results.fetchPriorities = [...previousPriorities.values()]
            .filter((prior) => plannedHeads.get(prior.number) === prior.head && wasPublished(prior))
            .map((prior) => ({ ...prior, published: true }));
        return { base, upstream, ...results };
    }
    if (tree === baseTree && !newMain) return { base, upstream, ...results };
    git(dir, "read-tree", "--reset", "-u", tree);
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
    if (overlayPaths.size || keepDeleted.length) {
        const paths = [...overlayPaths.values()].map(({ record }) => record);
        const overlay = `${JSON.stringify({ ...header(accepted), paths })}\n`;
        if (Buffer.byteLength(overlay) > OVERLAY_MAX_BYTES)
            throw new Error("The rollback record exceeds its size limit.");
        writeFileSync(join(dir, OVERLAY), overlay);
        git(dir, "add", "--", OVERLAY);
    }
    tree = git(dir, "write-tree").trim();
    if (expected?.tree && tree !== expected.tree) {
        throw new Error(`Rebuilt tree ${tree} does not match planned tree ${expected.tree}.`);
    }
    const candidateOverlay = fileId(dir, tree, OVERLAY);
    if (candidateOverlay) {
        for (const prior of fetchPriorities) {
            if (!prior.published) prior.overlay = candidateOverlay;
        }
    }
    if (tree === baseTree) return { base, upstream, ...results };
    console.log(`Candidate tree: ${tree}`);
    return { base, upstream, tree, ...results };
}

/** Only the trusted writer calls this, without running any downloaded extension. */
export function publishSync(
    dir: string,
    fork: string,
    candidate: Candidate,
    token?: string,
): string {
    const { base, upstream, tree } = candidate;
    const commit = git(
        dir,
        ...BOT,
        "commit-tree",
        tree,
        "-p",
        base,
        ...(contains(dir, base, upstream) ? [] : ["-p", upstream]),
        "-m",
        "Sync gallery from upstream",
    ).trim();
    const hooks = join(REPO, ".github/sync-hooks");
    accessSync(join(hooks, "pre-push"), constants.X_OK);
    const args = ["-c", `core.hooksPath=${hooks}`];
    const env: NodeJS.ProcessEnv = { ...process.env, GALLERY_EXPECTED_HEAD: base };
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

export async function publishPlannedSync(
    dir: string,
    remotes: Remotes,
    candidate: Candidate,
    pulls: Pull[],
    token?: string,
): Promise<string> {
    const livePulls = await listOpenPulls();
    // Read main after the paginated query, immediately before the synchronous push.
    const liveMain = git(dir, "ls-remote", "--exit-code", remotes.upstream, MAIN).split("\t")[0];
    if (liveMain !== candidate.upstream || JSON.stringify(livePulls) !== JSON.stringify(pulls)) {
        throw new Error(
            "Upstream main or the open pull requests changed during the run. Start a new run.",
        );
    }
    return publishSync(dir, remotes.fork, candidate, token);
}

export function freshValidationTimeout(only: string[] | undefined, remaining: number) {
    const timeout =
        only === undefined
            ? BASELINE_TIMEOUT_MS
            : only.length
              ? PULL_TIMEOUT_MS
              : METADATA_TIMEOUT_MS;
    // Leave time for cheap metadata checks when a load check no longer fits.
    const reserve = only?.length ? METADATA_RESERVE_MS : 0;
    return remaining >= timeout + CONTAINER_CLEANUP_MS + reserve ? timeout : undefined;
}

export function logValidationResult(
    result: Pick<SpawnSyncReturns<string>, "stdout" | "stderr" | "error">,
) {
    // Write both markers and all diagnostics to one stream so the runner reads them in order.
    const marker = randomUUID();
    const parts = [
        `::stop-commands::${marker}`,
        result.stdout,
        result.stderr,
        result.error?.message,
        `::${marker}::`,
    ];
    process.stdout.write(`${parts.filter(Boolean).join("\n")}\n`);
}

function validateInContainer(
    dir: string,
    pocket: string,
    only: string[] | undefined,
    timeout: number,
): boolean {
    const name = `gallery-validate-${randomUUID()}`;
    const result = spawnSync(
        "docker",
        [
            "run",
            "--rm",
            "--pull=never",
            "--name",
            name,
            "--user=65534:65534",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--read-only",
            "--tmpfs",
            "/tmp:rw,nosuid,nodev,mode=1777,size=512m",
            "--workdir=/tmp",
            "--env=HOME=/tmp",
            "--pids-limit=256",
            "--memory=3g",
            "--cpus=2",
            "--mount",
            `type=bind,src=${resolve(REPO)},dst=/gallery,readonly`,
            "--mount",
            `type=bind,src=${pocket},dst=/pocket,readonly`,
            "--mount",
            `type=bind,src=${join(dir, "entries")},dst=/entries,readonly`,
            VALIDATOR_IMAGE,
            // Reserve Docker's own error codes for errors starting the container.
            "sh",
            "-c",
            'node "$@" || exit 1',
            "validator",
            "/gallery/scripts/validate.ts",
            "--pocket",
            "/pocket",
            "--entries",
            "/entries",
            ...(only?.length === 0
                ? ["--metadata-only"]
                : (only?.flatMap((entry) => ["--only", entry]) ?? [])),
        ],
        { encoding: "utf8", timeout, maxBuffer: 2 * 1024 * 1024 },
    );
    if (result.error) {
        spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: CONTAINER_CLEANUP_MS });
    }
    logValidationResult(result);
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (result.status === 125 || (result.error && code !== "ETIMEDOUT" && code !== "ENOBUFS")) {
        throw new Error("The validation container could not run.");
    }
    return result.status === 0;
}

function output(values: Record<string, string>) {
    appendFileSync(
        process.env.GITHUB_OUTPUT!,
        Object.entries(values)
            .map(([key, value]) => `${key}=${value}\n`)
            .join(""),
    );
}

// The runner passes only the digest in its environment, not the potentially large lists.
export function writeSyncState(file: string, state: SyncState): string {
    const bytes = Buffer.from(JSON.stringify(state));
    writeFileSync(file, bytes);
    return createHash("sha256").update(bytes).digest("hex");
}

export function readSyncState(file: string, digest: string | undefined, base: string): SyncState {
    const bytes = readFileSync(file);
    if (createHash("sha256").update(bytes).digest("hex") !== digest) {
        throw new Error("The sync handoff digest does not match the trusted workflow output.");
    }
    const state = JSON.parse(bytes.toString("utf8"));
    if (state?.base !== base) throw new Error("The sync handoff is for a different fork revision.");
    return {
        base,
        upstream: objectId(state.upstream, "planned upstream"),
        pulls: parsePulls(state.pulls),
        accepted: parsePulls(state.accepted),
        skipped: parseSkips(state.skipped),
        tree: state.tree === undefined ? undefined : objectId(state.tree, "validated tree"),
        validator: state.validator === undefined ? undefined : validatorId(state.validator),
    };
}

async function run() {
    const [mode, handoff, checkout, pocket, verdictFile] = process.argv.slice(2);
    if (process.env.GITHUB_REPOSITORY !== FORK || process.env.GITHUB_REF !== MAIN) {
        throw new Error(`The sync runs only on ${FORK} main.`);
    }
    if (!handoff)
        throw new Error("Use a sync handoff file with plan, validate, publish, or report.");
    const base = objectId(process.env.GITHUB_SHA, "workflow base");
    if (mode === "report") {
        const token = process.env.GITHUB_TOKEN;
        if (!token) throw new Error("The issue reporter needs its GitHub token.");
        const { skipped } = readSyncState(handoff, process.env.GALLERY_STATE_SHA, base);
        await reportSkips(skipped, token);
        return;
    }
    if (!checkout)
        throw new Error("Use plan, validate, or publish with a separate candidate checkout.");
    const dir = resolve(checkout);
    if (mode === "plan") {
        const { upstream } = fetchHeads(dir, REMOTES, base);
        const pulls = await listOpenPulls();
        const workflow = readFileSync(join(REPO, ".github/workflows/validate.yml"), "utf8");
        const ref = /^ {4}POCKET_REF: (v\d+\.\d+\.\d+)[ \t]*(?:#.*)?$/m.exec(workflow)?.[1];
        if (!ref) throw new Error("Expected a pinned POCKET_REF release in validate.yml.");
        const work =
            !contains(dir, base, upstream) || !!fileId(dir, base, OVERLAY) || pulls.length > 0;
        let verdictRun = "";
        if (work && process.env.GITHUB_TOKEN) {
            try {
                verdictRun = await findVerdictRun(
                    process.env.GITHUB_TOKEN,
                    process.env.GITHUB_RUN_ID,
                );
            } catch (error) {
                console.log(
                    `Cannot look up previous validator results: ${(error as Error).message}`,
                );
            }
        }
        const stateSha = writeSyncState(handoff, {
            base,
            upstream,
            pulls,
            accepted: [],
            skipped: [],
        });
        output({
            state_sha: stateSha,
            pocket_ref: ref,
            image: VALIDATOR_IMAGE,
            work: String(work),
            verdict_run: verdictRun,
            verdict_artifact: VERDICT_ARTIFACT,
        });
        return;
    }

    const state = readSyncState(handoff, process.env.GALLERY_STATE_SHA, base);
    const { upstream, pulls } = state;
    if (mode === "validate" && pocket) {
        const pocketDir = resolve(pocket);
        const validator = createHash("sha256")
            .update(
                JSON.stringify([
                    VALIDATOR_IMAGE,
                    git(pocketDir, "rev-parse", "HEAD").trim(),
                    git(
                        dir,
                        "ls-tree",
                        base,
                        "--",
                        ".gitattributes",
                        "package.json",
                        "scripts",
                        "schema",
                    ),
                ]),
            )
            .digest("hex");
        const memo = validationMemo(verdictFile, validator);
        let remaining = VALIDATION_BUDGET_MS;
        const result = prepareSync(
            dir,
            REMOTES,
            base,
            { upstream },
            {
                open: pulls,
                validator,
                fetchCursor: memo.fetchCursor,
                fetchPriorities: memo.fetchPriorities,
                validate: (candidate, only) =>
                    memo.validate(
                        git(candidate, "ls-files", "-s", "-z", "--", "entries"),
                        only,
                        () => {
                            // This callback runs only for a fresh check, including metadata-only checks.
                            const timeout = freshValidationTimeout(only, remaining);
                            if (timeout === undefined) return "deferred";
                            const started = performance.now();
                            try {
                                return validateInContainer(candidate, pocketDir, only, timeout);
                            } finally {
                                remaining -= performance.now() - started;
                            }
                        },
                    ),
            },
        );
        memo.save(
            result.skipped!.some(
                ({ reason }) =>
                    reason === "deferred" || reason === "retained" || reason === "fetchDeferred",
            ),
            result.fetchCursor,
            result.fetchPriorities,
        );
        const stateSha = writeSyncState(handoff, {
            ...state,
            accepted: result.accepted!,
            skipped: result.skipped!,
            tree: result.tree,
            validator,
        });
        output({ tree: result.tree ?? "", state_sha: stateSha });
        return;
    }
    if (mode === "publish") {
        const token = process.env.GITHUB_TOKEN;
        if (!token) throw new Error("The publish step needs its GitHub token.");
        const { accepted, tree, validator } = state;
        if (!tree || !validator) throw new Error("The handoff does not contain a validated tree.");
        const plannedHeads = new Map(pulls.map(({ number, head }) => [number, head]));
        if (accepted.some(({ number, head }) => plannedHeads.get(number) !== head)) {
            throw new Error("An accepted pull request is not in the trusted plan.");
        }
        const result = prepareSync(
            dir,
            REMOTES,
            base,
            { upstream, tree },
            { open: accepted, replay: true, validator },
        );
        if (result.tree !== tree || JSON.stringify(result.accepted) !== JSON.stringify(accepted)) {
            throw new Error("The writer did not reproduce the validated pull requests and tree.");
        }
        await publishPlannedSync(dir, REMOTES, { base, upstream, tree }, pulls, token);
        return;
    }
    throw new Error("Use plan, validate, publish, or report.");
}

if (import.meta.main) {
    try {
        await run();
    } catch (error) {
        console.error(`Sync refused: ${(error as Error).message}`);
        process.exitCode = 1;
    }
}
