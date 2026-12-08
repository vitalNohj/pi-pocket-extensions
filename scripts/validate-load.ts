/** Run each extension load in its own worker. Only the validator decides whether it passed. */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
    isMainThread,
    MessageChannel,
    type MessagePort,
    Worker,
    workerData,
} from "node:worker_threads";

type Access = "owner" | "steer" | "view";
export interface Declares {
    extensions: string[];
    tools: string[];
    readOnlyTools: string[];
    hooks: string[];
    sections: string[];
    wraps: string[];
    routes: string[];
    client: Access | null;
    access: Access;
    /** Its slash commands, each with its scope: `conversation clock-zone`. Optional: older entries do not have it. */
    commands?: string[];
}
export interface ModuleInfo {
    file: string;
    error?: string;
    extensions: ({ name: string } & Pick<
        Declares,
        "tools" | "readOnlyTools" | "hooks" | "sections" | "wraps"
    >)[];
    web?: { routes: string[]; client?: Access; access?: Access; commands?: string[] };
}

type LoadInput = { pocket: string; name: string; files: Map<string, Uint8Array> };
type LoadResult = { module: ModuleInfo } | { error: string };
const LOAD_TIMEOUT_MS = 30_000;

export function loadExtension(
    pocket: string,
    name: string,
    files: Map<string, Uint8Array>,
    timeoutMs = LOAD_TIMEOUT_MS,
): Promise<LoadResult> {
    return new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        const worker = new Worker(new URL(import.meta.url), {
            workerData: { pocket, name, files, reply: port2 },
            transferList: [port2],
        });
        let result: LoadResult | undefined;
        const terminate = () => {
            void worker.terminate().catch(() => {});
        };
        const finish = (reply: LoadResult) => {
            clearTimeout(deadline);
            port1.close();
            resolve(reply);
        };
        const deadline = setTimeout(() => {
            // Even if termination is delayed, the worker must not keep the validator alive.
            terminate();
            worker.unref();
            finish({ error: `The load worker did not finish within ${timeoutMs} ms.` });
        }, timeoutMs);
        port1.once("message", (reply: LoadResult) => {
            result = reply;
            terminate();
        });
        worker.once("error", (error) => {
            const detail = error instanceof Error ? error.message : String(error);
            result = { error: `The load worker failed: ${detail}` };
        });
        worker.once("exit", (code) => {
            finish(
                result ?? { error: `The load worker exited before it completed (code ${code}).` },
            );
        });
    });
}

async function inspectExtension({ pocket, name, files }: LoadInput): Promise<LoadResult> {
    // The helpers isolate Pi Pocket's data before the server is loaded in this worker.
    const helpers = await import(pathToFileURL(join(pocket, "test", "helpers.ts")).href);
    try {
        const dataDir = join(helpers.root, `data-${name}`);
        for (const [file, bytes] of files) {
            const path = join(dataDir, "extensions", file);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, bytes);
        }

        const app = await helpers.openApp(helpers.scriptedModel(), dataDir);
        try {
            const owner = helpers.owner(app);
            const file = `${name}.ts`;
            try {
                await app.setExtensionEnabled(owner, file, true);
            } catch (error) {
                return { error: `The module did not load: ${(error as Error).message}` };
            }
            const modules = (await app.extensions(owner)).modules as ModuleInfo[];
            const module = modules.find((each) => each.file === file);
            if (!module) return { error: `Pi Pocket did not find the module ${file}.` };
            if (module.error !== undefined)
                return { error: `The module did not load: ${module.error}` };
            return { module };
        } finally {
            await app.close();
        }
    } finally {
        helpers.cleanUp();
    }
}

if (!isMainThread && workerData?.reply) {
    // Do not accept messages on the public parentPort. Keep the result port private before loading code.
    const port: MessagePort = workerData.reply;
    delete workerData.reply;
    const send = port.postMessage.bind(port);
    port.ref(); // Stay alive until the validator receives the result and terminates the worker.
    send(await inspectExtension(workerData as LoadInput));
}
