import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runJar, startSyntaxServer } from "./helpers/syntax-verifier.js";

const version = /^CodeNarc version \d+\.\d+\.\d+$/;

describe("Bundled Groovy syntax verifier", function () {
    it("rejects malformed stdin JSON without printing any source", async function () {
        const { status, stdout, stderr } = await runJar(["--verify-syntax"], '{"sources":[],"text":"do not echo"} trailing');
        assert.equal(status, 1);
        assert.equal(stdout, '{"results":[]}');
        assert.equal(stderr, "");
    });

    describe("HTTP", function () {
        let scratch;
        let server;
        let url;

        before(async function () {
            scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ngl-syntax-verifier-"));
            server = await startSyntaxServer(scratch);
            url = `http://127.0.0.1:${server.port}`;
        });

        after(async function () {
            try {
                await server?.stop();
            } finally {
                if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
            }
        });

        async function post(route, body, headers = {}) {
            return fetch(`${url}${route}`, {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body,
                signal: AbortSignal.timeout(30000),
            });
        }

        function pathSource(id, name, text) {
            const file = path.join(scratch, `${id}.groovy`);
            const bytes = Buffer.from(text, "utf8");
            fs.writeFileSync(file, bytes);
            return { id, name, path: file, sha256: createHash("sha256").update(bytes).digest("hex") };
        }

        it("isolates invalid entries in the same manifest on stdin and HTTP and applies HTTP filters", async function () {
            const syntax = "// café\r\ndef value = )\r\n";
            const conversion = "\n  break\n";
            const { sha256, ...file } = pathSource("syntax", "before/Sample.groovy", syntax);
            const normalizedHash = createHash("sha256").update(syntax.replaceAll("\r\n", "\n")).digest("hex");
            const rejected = [
                { id: "missing-text", name: "Missing.groovy" },
                { id: "legacy-inline", name: "Flow.groovy", text: conversion },
                { ...file, id: "missing-hash" },
                { ...file, id: "uppercase-hash", sha256: sha256.toUpperCase() },
                { ...file, id: "wrong-hash", sha256: normalizedHash },
                { ...file, id: "missing-file", path: path.join(scratch, "nonexistent.groovy"), sha256 },
                { ...file, id: "relative-path", path: path.basename(file.path), sha256 },
                { ...file, id: "directory", path: scratch, sha256 },
            ];
            const sources = [
                { ...file, sha256 },
                pathSource("conversion", "Flow.groovy", conversion),
                ...rejected,
                pathSource("valid", "after/Sample.groovy", "import missing.ProjectType\nassert false : 'Do not execute this script'\n"),
            ];
            const verdicts = {
                results: [
                    { id: "syntax", status: "syntax_error", line: 2, column: 13 },
                    { id: "conversion", status: "syntax_error", line: 2, column: 3 },
                    ...rejected.map(({ id }) => ({ id, status: "unavailable" })),
                    { id: "valid", status: "valid" },
                ],
            };
            const body = JSON.stringify({ sources });
            const { status, stdout, stderr } = await runJar(["--verify-syntax"], body);
            assert.equal(status, 0, stderr);
            assert.equal(stderr, "");
            assert.deepEqual(JSON.parse(stdout), verdicts);
            const response = await post("/verify-syntax", body, {
                "accept-encoding": "gzip",
                "x-request-id": "syntax-test",
            });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("content-type"), "application/json");
            assert.equal(response.headers.get("content-encoding"), "gzip");
            assert.equal(response.headers.get("x-request-id"), "syntax-test");
            assert.deepEqual(await response.json(), verdicts);
            assert.deepEqual(fs.readFileSync(file.path), Buffer.from(syntax, "utf8"));
        });

        it("rejects requests without a sources array and methods other than POST", async function () {
            const malformed = await post("/verify-syntax", '{"text":"do not echo"}');
            assert.equal(malformed.status, 400);
            assert.deepEqual(await malformed.json(), { results: [] });

            const wrongMethod = await fetch(`${url}/verify-syntax`, { signal: AbortSignal.timeout(30000) });
            assert.equal(wrongMethod.status, 405);
            assert.equal(wrongMethod.headers.get("allow"), "POST");
            assert.deepEqual(await wrongMethod.json(), { results: [] });
        });

        for (const route of ["/request", "/verify-syntax"]) {
            it(`rejects bodies above 50 MiB on ${route}`, async function () {
                const response = await post(route, Buffer.alloc(50 * 1024 * 1024 + 1, 0x20));
                assert.equal(response.status, 413);
                assert.deepEqual(await response.json(), { status: "error", errorMessage: "Request body too large" });
            });
        }

        it("preserves CodeNarc requests on the existing HTTP route", async function () {
            const response = await post("/request", JSON.stringify({ codeNarcArgs: ["-version"], futureField: true }));
            assert.equal(response.status, 200);
            const { status, statusCode, stdout, ...other } = await response.json();
            assert.equal(status, "success");
            assert.equal(statusCode, 200);
            assert.match(stdout, version);
            assert.deepEqual(other, {});
        });
    });
});
