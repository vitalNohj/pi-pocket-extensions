import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const VERDICT_ARTIFACT = "gallery-validation-v1";
const MAX_VERDICT_BYTES = 1024 * 1024;

/** Reuse only results for the same validator, dependency commit, entry blobs and selection. */
export function validationMemo(file: string | undefined, validator: string) {
    const cached = new Map<string, boolean>();
    if (file) {
        try {
            if (statSync(file).size > MAX_VERDICT_BYTES)
                throw new Error("Verdict file is too large.");
            const value: unknown = JSON.parse(readFileSync(file, "utf8"));
            if (!value || typeof value !== "object" || Array.isArray(value)) {
                throw new Error("Invalid verdict file.");
            }
            for (const [key, passed] of Object.entries(value)) {
                if (/^[0-9a-f]{64}$/.test(key) && typeof passed === "boolean")
                    cached.set(key, passed);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                console.log("Cannot reuse stored verdicts. Run the validator again.");
            }
        }
    }
    const checked = new Map<string, boolean>();
    return {
        validate(entries: string, only: string[] | undefined, check: () => boolean): boolean {
            const key = createHash("sha256")
                .update(JSON.stringify([validator, entries, only]))
                .digest("hex");
            const prior = checked.get(key) ?? cached.get(key);
            if (prior !== undefined)
                console.log("Reuse the validator verdict for identical inputs.");
            const passed = prior ?? check();
            checked.set(key, passed);
            return passed;
        },
        save(incomplete: boolean) {
            if (!file) return;
            // Keep failed attempts only while working through a deferred queue. Retry them after a full pass.
            const results = [...checked].filter(([, passed]) => passed || incomplete);
            const data = JSON.stringify(Object.fromEntries(results));
            if (Buffer.byteLength(data) > MAX_VERDICT_BYTES) return;
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, data);
        },
    };
}
