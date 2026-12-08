import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validationMemo } from "../scripts/sync-verdicts.ts";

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
