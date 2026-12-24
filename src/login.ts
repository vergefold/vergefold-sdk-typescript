/**
 * Use a `vf login` sign-in from the TypeScript SDK (ADR-0095 §7, ADR-0147
 * §4), so a script needs no credential of its own.
 *
 * `vf login` keeps each workspace's API base URL in
 * `<config dir>/vergefold/config.json`, and binds its sign-in to a key in the
 * OS keystore. This module reads the URL and hands the generated client a
 * function that returns an access token:
 *
 *     import { client } from "@vergefold/sdk/login";
 *
 *     const vergefold = client();      // the default workspace, or client("acme")
 *
 * The function runs `vf token --json`, which signs a proof with the key,
 * makes the exchange and prints a 15-minute access token and when it expires.
 * It keeps the token and runs `vf` again two minutes before it expires; calls
 * made at once share one run. `vf` must be installed where a script uses a
 * person's sign-in. On a server or in CI, give the client an app's
 * credentials instead: then no `vf` is needed. When the sign-in ends, calls
 * reject with `LoginError` until `vf login` is run again. This module writes
 * nothing. It runs a program, so it runs on Node.js and not in a browser. It
 * sends no group: a person acts as every group they are on (ADR-0144), and a
 * create names its group in its own body.
 *
 * Hand-written. It is published as `src/login.ts`, beside the generated
 * client, which is why it imports `./Client.js`.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { VergefoldClient } from "./Client.js";

/** The SDK gets its next access token this long before the current one expires. */
export const RENEW_BEFORE_SECONDS = 120;

/** What a missing `vf` says. */
export const NO_VF =
    "vf is not installed or not on PATH: a script that uses a person's sign-in runs `vf token` " +
    "(https://vergefold.com/docs/platform/cli). On a server or in CI, give the client an app's " +
    "credentials instead (a client id and secret), which need no vf.";

/** There is no usable sign-in. The message says what to run. */
export class LoginError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "LoginError";
    }
}

/** One workspace's sign-in, as `vf login` left it. */
export interface Login {
    workspace: string;
    /** The workspace's API base URL, `https://<slug>.vergefold.com/api/v1`. */
    url: string;
}

/** The directory `vf` keeps its files in: the same rule as `vf` itself. */
function configDir(): string {
    let base: string | undefined;
    if (process.platform === "win32") {
        base = process.env.APPDATA;
    } else {
        base = process.env.XDG_CONFIG_HOME;
        if (!base && process.env.HOME) {
            base = join(process.env.HOME, ".config");
        }
    }
    if (!base) {
        throw new LoginError("cannot find a config directory: HOME (or APPDATA) is not set");
    }
    return join(base, "vergefold");
}

/** A JSON file, or `undefined` when it does not exist. */
function read(path: string): unknown {
    let raw: string;
    try {
        raw = readFileSync(path, "utf8");
    } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") {
            return undefined;
        }
        throw new LoginError(`${path}: ${(error as Error).message}`);
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        throw new LoginError(`${path}: ${(error as Error).message}`);
    }
}

/** A JSON object's field, when the value is an object and the field a string. */
function text(value: unknown, field: string): string | undefined {
    const found = entry(value, field);
    return typeof found === "string" && found !== "" ? found : undefined;
}

function entry(value: unknown, field: string): unknown {
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[field] : undefined;
}

/** The sign-in for `workspace`, or for the default workspace (the first one signed in to). */
export function load(workspace?: string): Login {
    const directory = configDir();
    const config = read(join(directory, "config.json"));
    const name = workspace || text(config, "default");
    if (!name) {
        throw new LoginError("not signed in: run `vf login --workspace <slug>`");
    }
    const known = entry(entry(config, "workspaces"), name);
    if (known === undefined) {
        throw new LoginError(`not signed in to ${name}: run \`vf login --workspace ${name}\``);
    }
    const url = text(known, "url");
    if (!url) {
        throw new LoginError(`${directory}: not the files \`vf login\` writes`);
    }
    return { workspace: name, url };
}

/** What running a program gave: its exit status, stdout and stderr. */
export type Ran = [number, string, string];

/** Run a program with arguments; a missing program is `NO_VF`. */
function run(program: string, args: string[]): Promise<Ran> {
    return new Promise((resolve, reject) => {
        execFile(program, args, { timeout: 120_000, windowsHide: true }, (error, stdout, stderr) => {
            if ((error as { code?: unknown } | null)?.code === "ENOENT") {
                return reject(new LoginError(NO_VF));
            }
            const code = (error as { code?: unknown } | null)?.code;
            resolve([error ? (typeof code === "number" ? code : 1) : 0, String(stdout), String(stderr)]);
        });
    });
}

/** `vf token --json` for one sign-in: an access token and when it expires (Unix seconds). */
async function askVf(login: Login, vf: string, ran: typeof run): Promise<[string, number]> {
    const { workspace } = login;
    const [status, out, err] = await ran(vf, ["token", "--json", "--workspace", workspace]);
    if (status !== 0) {
        // `vf` says what is wrong and what to run: an ended sign-in, a missing key.
        const why = err.trim().replace(/^vf: /, "") || `it exited with ${status}`;
        throw new LoginError(`vf token for ${workspace}: ${why}`);
    }
    let answer: unknown;
    try {
        answer = JSON.parse(out);
    } catch {
        answer = undefined;
    }
    const token = text(answer, "access_token");
    if (!token) {
        throw new LoginError(`vf token for ${workspace} printed no access token`);
    }
    const expiresAt = entry(answer, "expires_at");
    // An expiry `vf` does not give is now: the token is not kept.
    return [token, typeof expiresAt === "number" ? expiresAt : 0];
}

/**
 * A function that returns a current access token for one sign-in. Pass it as
 * the generated client's `token`. Calls made at once share one run of `vf`.
 */
export function accessToken(
    login: Login,
    ran: typeof run = run,
    now: () => number = () => Date.now() / 1000,
    vf = "vf",
): () => Promise<string> {
    let token: string | undefined;
    let renewAt = 0;
    let pending: Promise<string> | undefined;
    return () => {
        if (token !== undefined && now() < renewAt) {
            return Promise.resolve(token);
        }
        pending ??= askVf(login, vf, ran)
            .then(([fresh, expiresAt]) => {
                token = fresh;
                renewAt = expiresAt - RENEW_BEFORE_SECONDS;
                return fresh;
            })
            .finally(() => {
                pending = undefined;
            });
        return pending;
    };
}

export const USER_AGENT = "vergefold-typescript";

/**
 * What a client built here calls itself, which the audit log records: the
 * name and the package's version, as `vergefold-typescript/0.1.0`. A copy
 * with no `package.json` beside it sends the name alone.
 */
export function userAgent(): string {
    try {
        const manifest: unknown = createRequire(import.meta.url)("../package.json");
        const version = text(manifest, "version");
        return version ? `${USER_AGENT}/${version}` : USER_AGENT;
    } catch {
        return USER_AGENT;
    }
}

/** What `client` passes on to the generated client's constructor. */
export interface ClientOptions {
    /** More headers for every request. One named here wins. */
    headers?: Record<string, string>;
    /** The default maximum time to wait for a response in seconds. */
    timeoutInSeconds?: number;
    /** The default number of times to retry a request. */
    maxRetries?: number;
    /** A custom fetch implementation. */
    fetch?: typeof fetch;
}

/**
 * The generated client for `workspace`'s sign-in, or the default workspace's.
 */
export function client(workspace?: string, options: ClientOptions = {}): VergefoldClient {
    const login = load(workspace);
    const headers: Record<string, string> = { ...options.headers };
    const named = (name: string) => Object.keys(headers).some((key) => key.toLowerCase() === name);
    // Named, so the audit log tells a script from `vf`. The caller's own wins.
    if (!named("user-agent")) {
        headers["User-Agent"] = userAgent();
    }
    return new VergefoldClient({
        ...options,
        baseUrl: login.url.replace(/\/+$/, ""),
        token: accessToken(login),
        headers,
    });
}
