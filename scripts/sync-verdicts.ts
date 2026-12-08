import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const VERDICT_ARTIFACT = "gallery-validation-v2";
export const VERDICT_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
export type ValidationResult = boolean | "deferred";
export type FetchPriority = {
    number: number;
    head: string;
    paths: string[];
    overlay?: string;
    published?: true;
};
type Verdict = { passed: boolean; checkedAt: number };

function readPriorities(value: unknown): FetchPriority[] {
    if (!Array.isArray(value)) return [];
    return value.filter(
        (item) =>
            Number.isSafeInteger(item?.number) &&
            item.number > 0 &&
            typeof item.head === "string" &&
            /^[0-9a-f]{40}$/.test(item.head) &&
            (item.overlay === undefined ||
                (typeof item.overlay === "string" && /^[0-9a-f]{40}$/.test(item.overlay))) &&
            (item.published === undefined || item.published === true) &&
            Array.isArray(item.paths) &&
            item.paths.every((path: unknown) => typeof path === "string" && !path.includes("\0")),
    );
}

/** Reuse only results for the same validator, dependency commit, entry blobs and selection. */
export function validationMemo(file: string | undefined, validator: string, now = Date.now) {
    const cached = new Map<string, Verdict>();
    let fetchCursor: number | undefined;
    let fetchPriorities: FetchPriority[] = [];
    const fresh = ({ checkedAt }: Verdict) => {
        const age = now() - checkedAt;
        return age >= 0 && age < VERDICT_MAX_AGE_MS;
    };
    if (file) {
        try {
            if (statSync(file).size > MAX_STATE_BYTES)
                throw new Error("Verdict file is too large.");
            const value: unknown = JSON.parse(readFileSync(file, "utf8"));
            if (!value || typeof value !== "object" || Array.isArray(value)) {
                throw new Error("Invalid verdict file.");
            }
            const progress = value as { fetchCursor?: unknown; fetchPriorities?: unknown };
            if (
                typeof progress.fetchCursor === "number" &&
                Number.isSafeInteger(progress.fetchCursor) &&
                progress.fetchCursor > 0
            ) {
                fetchCursor = progress.fetchCursor;
            }
            fetchPriorities = readPriorities(progress.fetchPriorities);
            for (const [key, verdict] of Object.entries(value)) {
                if (
                    /^[0-9a-f]{64}$/.test(key) &&
                    typeof verdict?.passed === "boolean" &&
                    Number.isSafeInteger(verdict.checkedAt) &&
                    fresh(verdict)
                ) {
                    cached.set(key, verdict);
                }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                console.log("Cannot reuse stored verdicts. Run the validator again.");
            }
        }
    }
    const checked = new Map<string, Verdict>();
    return {
        fetchCursor,
        fetchPriorities,
        validate(
            entries: string,
            only: string[] | undefined,
            check: () => ValidationResult,
        ): ValidationResult {
            const key = createHash("sha256")
                .update(JSON.stringify([validator, entries, only]))
                .digest("hex");
            const prior = checked.get(key) ?? cached.get(key);
            if (prior && fresh(prior)) {
                console.log("Reuse the validator verdict for identical inputs.");
                checked.set(key, prior);
                return prior.passed;
            }
            const passed = check();
            if (passed !== "deferred") checked.set(key, { passed, checkedAt: now() });
            return passed;
        },
        save(
            incomplete: boolean,
            nextFetchCursor?: number,
            nextFetchPriorities: FetchPriority[] = [],
        ) {
            if (!file) return;
            // Keep failed attempts only while working through a deferred queue. Retry them after a full pass.
            const results = [...checked].filter(
                ([, verdict]) => fresh(verdict) && (verdict.passed || incomplete),
            );
            const progress = { fetchCursor: nextFetchCursor, fetchPriorities: nextFetchPriorities };
            let data = JSON.stringify({ ...Object.fromEntries(results), ...progress });
            if (Buffer.byteLength(data) > MAX_STATE_BYTES) data = JSON.stringify(progress);
            // Do not resume from a cursor without its associated conflict priorities.
            if (Buffer.byteLength(data) > MAX_STATE_BYTES) data = "{}";
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, data);
        },
    };
}
