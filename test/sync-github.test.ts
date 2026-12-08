import assert from "node:assert/strict";
import { test } from "node:test";
import { findVerdictRun, listOpenPulls, reportSkips, type Skip } from "../scripts/sync-github.ts";

const upstream = "https://api.github.com/repos/TannerMidd/pi-pocket-extensions/pulls";
const issues = "https://api.github.com/repos/vitalNohj/pi-pocket-extensions/issues";

function json(value: unknown) {
    return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

test("open upstream heads are paginated without sending fork credentials", async (t) => {
    const entry = (number: number) => ({
        number,
        head: { sha: number.toString(16).padStart(40, "0") },
    });
    const fetch = t.mock.method(globalThis, "fetch", (input: string, options: RequestInit) => {
        const url = new URL(input);
        assert.equal(`${url.origin}${url.pathname}`, upstream);
        assert.equal(url.searchParams.get("state"), "open");
        assert.equal(url.searchParams.get("base"), "main");
        assert.equal(new Headers(options.headers).has("authorization"), false);
        assert.equal(options.method, undefined);
        if (url.searchParams.get("page") === "1") {
            return json(Array.from({ length: 100 }, (_, i) => entry(i + 2)));
        }
        assert.equal(url.searchParams.get("page"), "2");
        return json([entry(1)]);
    });
    assert.deepEqual(
        await listOpenPulls(),
        Array.from({ length: 101 }, (_, i) => ({
            number: i + 1,
            head: entry(i + 1).head.sha,
        })),
    );
    assert.equal(fetch.mock.callCount(), 2);
});

test("previous verdicts must come from an earlier sync on main", async (t) => {
    const actions = "https://api.github.com/repos/vitalNohj/pi-pocket-extensions/actions";
    t.mock.method(globalThis, "fetch", (input: string) => {
        const url = new URL(input);
        const endpoint = `${url.origin}${url.pathname}`;
        if (endpoint === `${actions}/workflows/sync-upstream.yml/runs`) {
            assert.equal(url.searchParams.get("branch"), "main");
            assert.equal(url.searchParams.get("status"), "completed");
            return json({
                workflow_runs: [
                    { id: 4, event: "workflow_dispatch" },
                    { id: 3, event: "pull_request" },
                    { id: 2, event: "schedule" },
                    { id: 1, event: "workflow_dispatch" },
                ],
            });
        }
        assert.ok(
            [`${actions}/runs/2/artifacts`, `${actions}/runs/1/artifacts`].includes(endpoint),
        );
        assert.equal(url.searchParams.get("name"), "gallery-validation-v2");
        return json({
            artifacts: [{ name: "gallery-validation-v2", expired: endpoint.includes("/2/") }],
        });
    });
    assert.equal(await findVerdictRun("test-token", "4"), "1");
});

test("one issue in the fork lists current skips, closes, and reopens without duplicates", async (t) => {
    let issue: { title: string; body: string; state: string } | undefined;
    const writes: string[] = [];
    const bot = { login: "github-actions[bot]" };
    const html_url = "https://github.com/vitalNohj/pi-pocket-extensions/issues/42";
    const fake = {
        number: 20,
        title: "Upstream gallery pull requests skipped by sync",
        body: "<!-- gallery-sync-skips -->",
        state: "open",
        user: { login: "someone-else" },
    };
    t.mock.method(globalThis, "fetch", (input: string, options: RequestInit) => {
        const url = new URL(input);
        const endpoint = `${url.origin}${url.pathname}`;
        assert.equal(new Headers(options.headers).get("authorization"), "Bearer test-token");
        assert.equal(options.redirect, "error");
        if (!options.method) {
            assert.equal(endpoint, issues);
            assert.equal(url.searchParams.get("state"), "all");
            return json([fake, ...(issue ? [{ ...issue, number: 42, user: bot, html_url }] : [])]);
        }
        writes.push(options.method);
        if (options.method === "POST") {
            assert.equal(endpoint, issues);
            assert.equal(issue, undefined);
            issue = { ...JSON.parse(options.body as string), state: "open" };
        } else {
            assert.equal(options.method, "PATCH");
            assert.equal(endpoint, `${issues}/42`);
            assert.ok(issue);
            issue = { ...issue, ...JSON.parse(options.body as string) };
        }
        return json({ ...issue, number: 42, user: bot, html_url });
    });

    await reportSkips([], "test-token");
    assert.equal(issue, undefined);
    const skips: Skip[] = [
        { number: 202, reason: "conflict" },
        { number: 203, reason: "validation" },
        { number: 204, reason: "entryRequired" },
    ];
    await reportSkips(skips, "test-token");
    const current = () => issue!;
    assert.match(current().body, /\/pull\/202 — Does not merge cleanly/);
    assert.match(current().body, /\/pull\/203 — Did not pass the fork's entry validator/);
    assert.match(
        current().body,
        /\/pull\/204 — Changes Markdown without adding or updating a catalog entry/,
    );
    await reportSkips(skips, "test-token");
    await reportSkips([skips[1]!], "test-token");
    assert.doesNotMatch(current().body, /\/pull\/202/);
    await reportSkips([], "test-token");
    assert.equal(current().state, "closed");
    await reportSkips(skips, "test-token");
    assert.equal(current().state, "open");
    assert.deepEqual(writes, ["POST", "PATCH", "PATCH", "PATCH"]);
});

test("a large skip list fits in one issue and the report log contains the full list", async (t) => {
    const skips: Skip[] = Array.from({ length: 800 }, (_, i) => ({
        number: 1000 + i,
        reason: "entryRequired",
    }));
    const output = t.mock.method(console, "log", () => {});
    let body = "";
    const fetch = t.mock.method(globalThis, "fetch", (input: string, options: RequestInit) => {
        const url = new URL(input);
        assert.equal(`${url.origin}${url.pathname}`, issues);
        if (!options.method) return json([]);
        assert.equal(options.method, "POST");
        body = JSON.parse(options.body as string).body;
        if (body.length > 65_536) return new Response(null, { status: 422 });
        return json({ html_url: "https://github.com/vitalNohj/pi-pocket-extensions/issues/42" });
    });
    await reportSkips(skips, "test-token", "12345");
    assert.equal(fetch.mock.callCount(), 2);
    assert.ok(Buffer.byteLength(body) <= 65_536);
    assert.match(body, /<!-- gallery-sync-skips -->/);
    assert.match(
        body,
        /\/pull\/1000 — Changes Markdown without adding or updating a catalog entry/,
    );
    assert.doesNotMatch(body, /\/pull\/1799/);
    assert.match(
        body,
        /https:\/\/github\.com\/vitalNohj\/pi-pocket-extensions\/actions\/runs\/12345/,
    );
    const lines = output.mock.calls.flatMap(({ arguments: args }) => args.join(" ").split("\n"));
    const reported = lines.filter((line) =>
        line.startsWith("- https://github.com/TannerMidd/pi-pocket-extensions/pull/"),
    );
    assert.equal(reported.length, skips.length);
    assert.match(
        reported.at(-1)!,
        /\/pull\/1799 — Changes Markdown without adding or updating a catalog entry/,
    );
});
