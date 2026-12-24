// The sign-in loader (`src/login.ts`), compiled, against a local server, a
// config directory written the way `vf login` writes one, and a stub `vf` on
// PATH. The publish workflow runs this after the compile: `npm test`. Nothing
// here reaches the network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";

import { LoginError, NO_VF, accessToken, client, load } from "../dist/login.js";

/** Every request the server got: its method, path and headers. */
const seen = [];
let server;
let base;
/** Each run of the stub `vf`, one line of arguments each. */
let vfLog;

const runs = () => readFileSync(vfLog, "utf8").split("\n").filter(Boolean);

before(async () => {
    server = createServer((request, response) => {
        request.resume();
        request.on("end", () => {
            seen.push({ method: request.method, path: request.url, headers: request.headers });
            const answer = (status, value) => {
                response.writeHead(status, { "Content-Type": "application/json" });
                response.end(JSON.stringify(value));
            };
            if (request.url === "/api/v1/users/me") return answer(200, { id: "usr-1", email: "a@example.com" });
            return answer(404, { message: "no such route" });
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}/api/v1`;

    // The config file, in the shape `vf login` writes; `acme`'s `team` is one
    // an older `vf` saved, which is ignored. No credentials file: the loader
    // never reads it (ADR-0147 §4).
    const config = mkdtempSync(join(tmpdir(), "vergefold-login-"));
    mkdirSync(join(config, "vergefold"));
    writeFileSync(
        join(config, "vergefold", "config.json"),
        JSON.stringify({
            default: "acme",
            workspaces: { acme: { url: `${base}/`, team: "team-1" }, old: { url: base } },
        }),
    );
    process.env.XDG_CONFIG_HOME = config;
    delete process.env.APPDATA;

    // A stub `vf`: it logs its arguments, refuses the ended sign-in `old` as
    // `vf` does, and prints `vf token --json`'s answer for any other.
    const bin = mkdtempSync(join(tmpdir(), "vergefold-vf-"));
    vfLog = join(bin, "runs.log");
    writeFileSync(vfLog, "");
    writeFileSync(
        join(bin, "vf"),
        [
            "#!/bin/sh",
            `echo "$*" >> '${vfLog}'`,
            'case "$*" in *"--workspace old"*) echo "vf: your sign-in to old has ended: run \\`vf login --workspace old\\`" >&2; exit 1;; esac',
            `printf '{"access_token":"access-1","expires_at":4102444800}\\n'`,
            "",
        ].join("\n"),
        { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
});

after(() => server.close());

test("the default workspace's sign-in is read as vf login left it", () => {
    assert.deepEqual(load(), { workspace: "acme", url: `${base}/` });
    assert.deepEqual(load("old"), { workspace: "old", url: base });
});

test("a workspace nobody signed in to names the command to run", () => {
    assert.throws(() => load("nobody"), (error) => error instanceof LoginError && error.message.includes("vf login --workspace nobody"));
});

// Red if the loader ran anything but `vf token --json` for its own workspace,
// ran it for each call, or the calls lost the token, the name or gained a group.
test("a client runs vf token once, then calls with the access token and its own name, and no group", async () => {
    seen.length = 0;
    writeFileSync(vfLog, "");
    const vergefold = client();
    const me = await vergefold.users.getSelf();
    await vergefold.users.getSelf();
    assert.equal(me.id, "usr-1");
    assert.deepEqual(runs(), ["token --json --workspace acme"]);

    const calls = seen.filter((request) => request.path === "/api/v1/users/me");
    assert.equal(calls.length, 2);
    for (const call of calls) {
        assert.equal(call.headers.authorization, "Bearer access-1");
        assert.equal(call.headers["x-vf-team-id"], undefined);
        assert.match(call.headers["user-agent"], /^vergefold-typescript\/\d+\.\d+\.\d+$/);
    }
    // No request went to the token endpoint: only `vf` exchanges.
    assert.equal(seen.filter((request) => request.path.includes("oauth")).length, 0);
});

test("the caller's own headers win", async () => {
    seen.length = 0;
    const vergefold = client("acme", { headers: { "user-agent": "mine", "x-other": "1" } });
    await vergefold.users.getSelf();
    const call = seen.find((request) => request.path === "/api/v1/users/me");
    assert.equal(call.headers["user-agent"], "mine");
    assert.equal(call.headers["x-other"], "1");
});

// Red if what `vf` said on failure were lost.
test("a sign-in that has ended says what vf says: sign in again", async () => {
    await assert.rejects(
        client("old").users.getSelf(),
        (error) => error instanceof LoginError && error.message.includes("vf login --workspace old"),
    );
});

// Red if a missing `vf` surfaced as a bare spawn error, or stopped naming the
// way out that needs no `vf`.
test("a missing vf names the app alternative", async () => {
    const token = accessToken({ workspace: "acme", url: base }, undefined, undefined, join(tmpdir(), "no-such-dir", "vf"));
    await assert.rejects(token(), (error) => error instanceof LoginError && error.message === NO_VF);
    assert.match(NO_VF, /an app's credentials/);
});

// Red if each call ran `vf`, calls made at once each ran it, or the token
// were kept to its last second.
test("a token is renewed two minutes before it expires, and calls made at once share one run", async () => {
    let clock = 1000;
    let ran = 0;
    const vf = async () => {
        ran += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return [0, JSON.stringify({ access_token: `access-${ran}`, expires_at: 1900 }), ""];
    };
    const token = accessToken({ workspace: "acme", url: base }, vf, () => clock);

    assert.deepEqual(await Promise.all([token(), token(), token()]), ["access-1", "access-1", "access-1"]);
    assert.equal(ran, 1);
    clock = 1779;
    assert.equal(await token(), "access-1");
    clock = 1780;
    assert.equal(await token(), "access-2");
    assert.equal(ran, 2);
});
