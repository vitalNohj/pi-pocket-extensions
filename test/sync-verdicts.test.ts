import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VERDICT_MAX_AGE_MS, validationMemo } from "../scripts/sync-verdicts.ts";

test("validation progress survives an incomplete run only for identical inputs", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gallery-verdicts-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "verdicts.json");
    const alreadyChecked = () => assert.fail("An identical input was already checked");
    const first = validationMemo(file, "validator-a");
    assert.equal(
        first.validate("entries-a", undefined, () => true),
        true,
    );
    assert.equal(
        first.validate("entries-b", ["one-clock"], () => false),
        false,
    );
    first.save(true);

    const next = validationMemo(file, "validator-a");
    assert.equal(next.validate("entries-a", undefined, alreadyChecked), true);
    assert.equal(next.validate("entries-b", ["one-clock"], alreadyChecked), false);
    assert.equal(
        next.validate("entries-b", ["two-clock"], () => true),
        true,
    );
    assert.equal(
        next.validate("entries-c", ["one-clock"], () => true),
        true,
    );
    assert.equal(
        validationMemo(file, "validator-b").validate("entries-a", undefined, () => false),
        false,
    );
    next.save(false);

    const complete = validationMemo(file, "validator-a");
    assert.equal(complete.validate("entries-a", undefined, alreadyChecked), true);
    assert.equal(
        complete.validate("entries-b", ["one-clock"], () => true),
        true,
    );
});

test("an incomplete fetch queue saves the next cursor, and a complete fetch clears it", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gallery-verdict-cursor-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "verdicts.json");
    const load = () => validationMemo(file, "validator-a");
    assert.equal(load().fetchCursor, undefined);
    const prior = { number: 33, head: "a".repeat(40), paths: ["README.md"] };
    load().save(true, 34, [prior]);
    const resumed = load();
    assert.equal(resumed.fetchCursor, 34);
    assert.deepEqual(resumed.fetchPriorities, [prior]);
    resumed.save(false);
    assert.equal(load().fetchCursor, undefined);
    assert.deepEqual(load().fetchPriorities, []);
});

test("reusing a pass does not extend its age or need time for a new check", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gallery-verdict-age-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "verdicts.json");
    let time = 1000;
    const memo = () => validationMemo(file, "validator-a", () => time);
    const first = memo();
    assert.equal(
        first.validate("entries-a", undefined, () => true),
        true,
    );
    first.save(false);

    time += VERDICT_MAX_AGE_MS - 1;
    const reused = memo();
    assert.equal(
        reused.validate("entries-a", undefined, () => "deferred"),
        true,
    );
    reused.save(false);

    time++;
    const expired = memo();
    assert.equal(
        expired.validate("entries-a", undefined, () => "deferred"),
        "deferred",
    );
    assert.equal(
        expired.validate("entries-a", undefined, () => false),
        false,
    );
});
