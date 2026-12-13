import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodeNarcCaller } from "../lib/codenarc-caller.js";

const tmpVars = ["TMPDIR", "TMP", "TEMP"];

function setTmp(dir) {
    for (const key of tmpVars) process.env[key] = dir;
}

function restoreTmp(priorTmp) {
    for (const [key, value] of priorTmp) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

// Read and verify the actual input bytes at the wire boundary, not a second copy sent by the client.
function interceptSyntax(respond) {
    const realFetch = globalThis.fetch;
    const failures = [];
    globalThis.fetch = async (url, opts) => {
        if (!String(url).endsWith("/verify-syntax")) return realFetch(url, opts);
        try {
            assert.equal(opts.redirect, "error");
            const body = JSON.parse(opts.body);
            assert.deepEqual(Object.keys(body), ["sources"]);
            const sources = body.sources.map((entry) => {
                assert.deepEqual(Object.keys(entry).sort(), ["id", "name", "path", "sha256"]);
                assert(path.isAbsolute(entry.path));
                const bytes = fs.readFileSync(entry.path);
                assert.equal(entry.sha256, createHash("sha256").update(bytes).digest("hex"));
                return { ...entry, bytes, text: bytes.toString("utf8") };
            });
            const results = respond(sources);
            return results instanceof Response ? results : Response.json({ results });
        } catch (error) {
            failures.push(error);
            throw error;
        }
    };
    return () => {
        globalThis.fetch = realFetch;
        if (failures.length) throw failures[0];
    };
}

describe("Fix validation transport contract", function () {
    for (const httpFailure of [false, true]) {
        it(`uses path-only HTTP and ${httpFailure ? "cleans candidates on request failure" : "preserves independent candidate verdicts"}`, async function () {
            const priorTmp = new Map(tmpVars.map((key) => [key, process.env[key]]));
            const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ngl-transport-")));
            const originalPath = path.join(tmp, "Original.groovy");
            const text = "// café 😀\r\nprintln 'ok'\r\n";
            fs.writeFileSync(originalPath, text);
            setTmp(tmp);
            const sources = ["disk", "rejected", "peer"].map((id) => ({
                id, name: id + ".groovy", text, originalPath: id === "disk" ? originalPath : undefined,
            }));
            let requests = 0;
            let rejectedPath;
            const restore = interceptSyntax((entries) => {
                requests++;
                assert.deepEqual(entries.map(({ id }) => id), sources.map(({ id }) => id));
                assert.equal(entries[0].path, originalPath);
                for (const entry of entries.slice(1)) {
                    assert.equal(path.dirname(path.dirname(entry.path)), tmp);
                    assert.deepEqual(entry.bytes, Buffer.from(text));
                    if (process.platform !== "win32") {
                        assert.equal(fs.statSync(path.dirname(entry.path)).mode & 0o777, 0o700);
                        assert.equal(fs.statSync(entry.path).mode & 0o777, 0o600);
                    }
                }
                rejectedPath = entries[1].path;
                return httpFailure ? new Response(null, { status: 503 }) : [
                    { id: "peer", status: "valid" }, { id: "disk", status: "unavailable" },
                    { id: "rejected", status: "syntax_error", line: 2, column: 3 },
                ];
            });
            try {
                const caller = new CodeNarcCaller([], "running", [], {}, {});
                const result = await caller.verifySyntax(sources, { retainRejected: true });
                assert.equal(requests, 1);
                const kept = [path.basename(originalPath)];
                if (httpFailure) {
                    assert.equal(result.size, 0);
                } else {
                    assert.equal(result.get("disk").status, "unavailable");
                    assert.equal(result.get("peer").status, "valid");
                    assert.deepEqual(result.get("rejected"), { status: "syntax_error", line: 2, column: 3, candidatePath: rejectedPath });
                    assert.deepEqual(fs.readFileSync(rejectedPath), Buffer.from(text));
                    kept.push(path.relative(tmp, path.dirname(rejectedPath)), path.relative(tmp, rejectedPath));
                }
                assert.deepEqual(fs.readdirSync(tmp, { recursive: true }).sort(), kept.sort());
            } finally {
                try {
                    restore();
                } finally {
                    restoreTmp(priorTmp);
                    fs.rmSync(tmp, { force: true, recursive: true });
                }
            }
        });
    }

    for (const { status, expected, title } of [
        { status: 404, expected: "valid", title: "verifies with the bundled jar when a running daemon lacks path verification" },
        { status: 200, expected: "unavailable", title: "keeps the daemon's unavailable verdict without retrying locally" },
    ]) {
        it(title, async function () {
            const source = { id: "editor", name: "Buffer.groovy", text: "def x = 1\n" };
            const caller = new CodeNarcCaller([], "running", [], {}, {});
            let requests = 0;
            let stagedPath;
            const restore = interceptSyntax((entries) => {
                requests++;
                assert.deepEqual(entries.map(({ id }) => id), [source.id]);
                stagedPath = entries[0].path;
                return status === 404 ? new Response(null, { status }) : [{ id: source.id, status: "unavailable" }];
            });
            try {
                const result = await caller.verifySyntax([source]);
                assert.equal(result.size, 1);
                assert.equal(result.get(source.id)?.status, expected);
                assert.equal(requests, 1);
                assert(!fs.existsSync(stagedPath));
            } finally {
                restore();
            }
        });
    }

    it("sends only path metadata on direct Java stdin", async function () {
        const caller = new CodeNarcCaller([], "unknown", [], {}, {});
        caller.directJavaCaller = {};
        let stdin;
        caller.verifySyntaxWithJava = (body) => {
            stdin = JSON.parse(body);
            return JSON.stringify({ results: [{ id: "source", status: "valid" }] });
        };
        const source = { id: "source", name: "Buffer.groovy", text: "// café\r\n", path: "/not-used" };
        const verdicts = await caller.verifySyntax([source]);
        const { id, name, text } = source;
        const file = stdin.sources[0].path;
        assert(path.isAbsolute(file));
        assert.deepEqual(stdin, { sources: [{ id, name, path: file, sha256: createHash("sha256").update(text).digest("hex") }] });
        assert(!fs.existsSync(file));
        assert.deepEqual(verdicts.get(id), { status: "valid", line: undefined, column: undefined });
    });
});
