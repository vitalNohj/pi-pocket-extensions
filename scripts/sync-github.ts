import { VERDICT_ARTIFACT } from "./sync-verdicts.ts";

const API = "https://api.github.com";
export const FORK = "vitalNohj/pi-pocket-extensions";
export const UPSTREAM = "TannerMidd/pi-pocket-extensions";
const ISSUE_TITLE = "Upstream gallery pull requests skipped by sync";
const ISSUE_MARKER = "<!-- gallery-sync-skips -->";

export type Pull = { number: number; head: string };
export const SKIP_REASONS = {
    scope: "Changes files outside the allowed catalog and Markdown scope, or uses an unsupported path or file type.",
    gitLimit: "Exceeds the history, output, or content limit for automatic review.",
    packLimit: "The Git fetch pack exceeds its size limit.",
    fetch: "The sync could not fetch the pinned files within the Git fetch limits.",
    fetchDeferred: "Not fetched before the run reached its Git fetch time budget.",
    priorityDeferred:
        "An earlier, previously published submission that touches the same files was deferred.",
    overlaySize: "The rollback record would be too large. Split or reduce the change.",
    deferred: "Not checked before the run reached its validation time budget.",
    retained: "The load recheck was deferred; the fork kept the already validated version.",
    revocation: "Changes revocations. Revocation changes must land on upstream main first.",
    sourceTransfer:
        "Changes an existing listing's source repository. Source transfers must land on upstream main first.",
    publicationDeferred:
        "Passed validation, but the run kept the previous catalog because not all checks could finish.",
    removal: "Removes a catalog entry. Pending changes can only add or update entries.",
    entryRequired: "Changes Markdown without adding or updating a catalog entry.",
    fork: "The fork owns an affected entry or document and keeps its own changes.",
    conflict: "Does not merge cleanly with the fork or another pending change.",
    validation: "Did not pass the fork's entry validator.",
} as const;
export type Skip = { number: number; reason: keyof typeof SKIP_REASONS };

export function objectId(value: unknown, description: string): string {
    if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) {
        throw new Error(`Expected a full Git object ID for ${description}.`);
    }
    return value;
}

function pullNumber(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new Error("Expected a positive pull request number.");
    }
    return value;
}

export function parsePulls(items: unknown): Pull[] {
    if (!Array.isArray(items)) throw new Error("Expected a list of open pull requests.");
    const pulls = items.map((item) => ({
        number: pullNumber(item?.number),
        head: objectId(item?.head, "pull request head"),
    }));
    pulls.sort((a, b) => a.number - b.number);
    if (new Set(pulls.map((item) => item.number)).size !== pulls.length) {
        throw new Error("The open pull request list has duplicate numbers. Start a new run.");
    }
    return pulls;
}

export function parseSkips(items: unknown): Skip[] {
    if (!Array.isArray(items)) throw new Error("Expected a list of skipped pull requests.");
    return items.map((item) => {
        if (!Object.hasOwn(SKIP_REASONS, item?.reason)) throw new Error("Unknown skip reason.");
        return { number: pullNumber(item.number), reason: item.reason };
    });
}

export function pullUrl(number: number): string {
    return `https://github.com/${UPSTREAM}/pull/${number}`;
}

function api(token?: string) {
    return async <T>(path: string, change?: { method: "POST" | "PATCH"; body: object }) => {
        const response = await fetch(`${API}${path}`, {
            method: change?.method,
            headers: {
                accept: "application/vnd.github+json",
                "x-github-api-version": "2022-11-28",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...(change ? { "content-type": "application/json" } : {}),
            },
            body: change && JSON.stringify(change.body),
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(
                `GitHub API: ${change?.method ?? "GET"} ${path} returned ${response.status}.`,
            );
        }
        return (await response.json()) as T;
    };
}

export async function listOpenPulls(): Promise<Pull[]> {
    const get = api(); // Public GET only. Never send the fork token to upstream.
    const pulls = [];
    for (let page = 1; ; page++) {
        const batch = await get<{ number: number; head: { sha: string } }[]>(
            `/repos/${UPSTREAM}/pulls?state=open&base=main&sort=created&direction=asc&per_page=100&page=${page}`,
        );
        pulls.push(...batch.map((pull) => ({ number: pull.number, head: pull.head.sha })));
        if (batch.length < 100) return parsePulls(pulls);
    }
}

/** Only results from this workflow on the fork's main are eligible, never a shared Actions cache. */
export async function findVerdictRun(token: string, current: string | undefined): Promise<string> {
    const get = api(token);
    const actions = `/repos/${FORK}/actions`;
    const { workflow_runs } = await get<{ workflow_runs: { id: number; event: string }[] }>(
        `${actions}/workflows/sync-upstream.yml/runs?branch=main&status=completed&per_page=5`,
    );
    const runs = workflow_runs.filter(
        ({ id, event }) =>
            Number.isSafeInteger(id) &&
            id > 0 &&
            String(id) !== current &&
            (event === "schedule" || event === "workflow_dispatch"),
    );
    const available = await Promise.all(
        runs.map(async ({ id }) => {
            const { artifacts } = await get<{ artifacts: { name: string; expired: boolean }[] }>(
                `${actions}/runs/${id}/artifacts?name=${VERDICT_ARTIFACT}`,
            );
            return artifacts.some(({ name, expired }) => name === VERDICT_ARTIFACT && !expired);
        }),
    );
    const run = runs[available.indexOf(true)];
    return run ? String(run.id) : "";
}

export async function reportSkips(skips: Skip[], token: string) {
    const request = api(token);
    const path = `/repos/${FORK}/issues`;
    type Issue = { number: number; body: string; state: string; html_url: string };
    let issue: Issue | undefined;
    for (let page = 1; ; page++) {
        const batch = await request<
            (Issue & {
                title: string;
                user?: { login: string };
                pull_request?: unknown;
            })[]
        >(`${path}?state=all&per_page=100&page=${page}`);
        issue = batch.find(
            (item) =>
                !item.pull_request &&
                item.user?.login === "github-actions[bot]" &&
                item.title === ISSUE_TITLE &&
                item.body?.includes(ISSUE_MARKER),
        );
        if (issue || batch.length < 100) break;
    }
    if (!issue && !skips.length) return;

    const state = skips.length ? "open" : "closed";
    const details = skips.length
        ? [
              "The latest sync skipped these pending changes:",
              "",
              ...skips.map(
                  ({ number, reason }) => `- ${pullUrl(number)} — ${SKIP_REASONS[reason]}`,
              ),
          ]
        : ["No open upstream pull requests are skipped by the sync now."];
    const body = [
        ISSUE_MARKER,
        "",
        ...details,
        "",
        `See the [sync workflow logs](https://github.com/${FORK}/actions/workflows/sync-upstream.yml) for details.`,
    ].join("\n");
    if (!issue) {
        const created = await request<Issue>(path, {
            method: "POST",
            body: { title: ISSUE_TITLE, body },
        });
        console.log(`Opened ${created.html_url}`);
    } else if (issue.body !== body || issue.state !== state) {
        await request(`${path}/${issue.number}`, { method: "PATCH", body: { body, state } });
        console.log(`Updated ${issue.html_url}`);
    }
}
