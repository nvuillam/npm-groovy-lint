import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodeNarcCaller } from "../lib/codenarc-caller.js";
import NpmGroovyLint from "../lib/groovy-lint.js";
import { runJar, startSyntaxServer } from "./helpers/syntax-verifier.js";

const cli = fileURLToPath(new URL("../lib/index.js", import.meta.url));
const brokenOriginal = "// CRLF input\r\ndef value = )\r\n";
const withSemicolon = "println 'ok';" + os.EOL;
const withoutSemicolon = "println 'ok'" + os.EOL;
const original = ["class Sample {", "void runTask() {", "    if (a == 2)", "      x = 1", "  }", "}", ""].join(os.EOL);
const firstPass = ["class Sample {", "void runTask() {", "    if (a == 2) {", "      x = 1", "    }", "  }", "}", ""].join(os.EOL);
const secondPass = firstPass.replace("void runTask", "  void runTask");

function rejection(entry) {
    assert(!Object.hasOwn(entry, "updatedSource"));
    assert(entry.errors.every(({ fixed }) => fixed !== true));
    const diagnostics = entry.errors.filter(({ rule }) => rule === "NglFixValidationError");
    assert.equal(diagnostics.length, 1);
    const [diagnostic] = diagnostics;
    assert.equal(diagnostic.severity, "error");
    assert(!Object.hasOwn(diagnostic, "range"));
    return diagnostic;
}

function assertNoFixes({ summary }) {
    assert.equal(summary.totalFixedNumber, 0);
    assert.deepEqual(summary.fixedRules, {});
}

function rejectedRun({ status, outputString, lintResult }, file) {
    assert.equal(status, 1);
    assert.equal(outputString, "");
    assertNoFixes(lintResult);
    return rejection(lintResult.files[file]);
}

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
async function withSyntax(respond, action) {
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
    let result;
    try {
        result = await action();
    } catch (error) {
        failures.push(error);
    } finally {
        globalThis.fetch = realFetch;
    }
    if (failures.length) throw failures[0];
    return result;
}

function unavailable(sources) {
    return sources.map(({ id }) => ({ id, status: "unavailable" }));
}

function unexpectedSyntax() {
    assert.fail("Unexpected syntax verification request");
}

describe("Fix validation transport contract", function () {
    it("uses the configured execution timeout for HTTP syntax verification", async function () {
        const caller = new CodeNarcCaller([], "running", [], {}, {});
        caller.execTimeout = 234567;
        const timeout = AbortSignal.timeout;
        const deadlines = [];
        AbortSignal.timeout = (ms) => {
            deadlines.push(ms);
            return timeout(ms);
        };
        try {
            const source = { id: "inline", name: "Sample.groovy", text: withoutSemicolon };
            const results = await withSyntax(() => [{ id: source.id, status: "valid" }], () => caller.verifySyntax([source]));
            assert.equal(results.get(source.id).status, "valid");
            assert.deepEqual(deadlines, [caller.execTimeout]);
        } finally {
            AbortSignal.timeout = timeout;
        }
    });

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
            const respond = (entries) => {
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
            };
            try {
                const caller = new CodeNarcCaller([], "running", [], {}, {});
                const result = await withSyntax(respond, () => caller.verifySyntax(sources, { retainRejected: true }));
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
                restoreTmp(priorTmp);
                fs.rmSync(tmp, { force: true, recursive: true });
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
            const result = await withSyntax((entries) => {
                requests++;
                assert.deepEqual(entries.map(({ id }) => id), [source.id]);
                stagedPath = entries[0].path;
                return status === 404 ? new Response(null, { status }) : [{ id: source.id, status: "unavailable" }];
            }, () => caller.verifySyntax([source]));
            assert.equal(result.size, 1);
            assert.equal(result.get(source.id)?.status, expected);
            assert.equal(requests, 1);
            assert(!fs.existsSync(stagedPath));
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

describe("Fix validation public entry points", function () {
    let root;
    let tmp;
    let server;
    const priorTmp = new Map();

    before(async function () {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ngl-validation-test-")));
        for (const key of tmpVars) priorTmp.set(key, process.env[key]);
        server = await startSyntaxServer(root);
    });

    beforeEach(function () {
        tmp = fs.mkdtempSync(path.join(root, "tmp-"));
        setTmp(tmp);
    });

    after(async function () {
        try {
            await server?.stop();
        } finally {
            restoreTmp(priorTmp);
            if (root) fs.rmSync(root, { force: true, recursive: true });
        }
    });

    function newLinter(overrides, origin) {
        return new NpmGroovyLint({
            path: root,
            output: "none",
            loglevel: "info",
            failon: "none",
            parse: false,
            insight: false,
            nolintafter: true,
            serverport: String(server.port),
            validatesyntax: true,
            rules: { IfStatementBraces: { severity: "warning" }, Indentation: { spacesPerIndentLevel: 2 } },
            ...overrides,
        }, { parseOptions: false, origin });
    }

    function assertNoStagedFiles() {
        assert.deepEqual(fs.readdirSync(tmp, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()), []);
    }

    it("keeps an empty inline source separate from files on disk", async function () {
        const file = path.join(tmp, "Marker.groovy");
        fs.writeFileSync(file, withSemicolon);
        for (const validatesyntax of [false, true]) {
            const instance = await newLinter({ path: tmp, source: "", fix: true, validatesyntax, rulesets: "UnnecessarySemicolon", rules: {} }).run();
            assert.equal(instance.status, 0);
            assert.equal(instance.outputString, "");
            assert.deepEqual(Object.keys(instance.lintResult.files), ["0"]);
            assert.deepEqual(instance.lintResult.files[0].errors, []);
            assertNoFixes(instance.lintResult);
            assert.equal(fs.readFileSync(file, "utf8"), withSemicolon);
        }
    });

    it("does not verify an unchanged original and keeps normal parsing independent", async function () {
        const file = path.join(root, "Original.groovy");
        fs.writeFileSync(file, brokenOriginal);
        await withSyntax(unexpectedSyntax, async () => {
            for (const [fix, parse, status] of [[true, false, 0], [true, true, 1], [false, true, 1]]) {
                const instance = await newLinter({ files: path.basename(file), fix, parse, failon: "error" }).run();
                assert.equal(instance.status, status);
                assert.equal(instance.outputString, "");
                assertNoFixes(instance.lintResult);
                assert.deepEqual(instance.lintResult.files[file]?.errors.map(({ rule }) => rule) ?? [], parse ? ["NglParseError"] : []);
            }
        });
        assert.equal(fs.readFileSync(file, "utf8"), brokenOriginal);
        assert.deepEqual(fs.readdirSync(tmp, { recursive: true }), []);
    });

    it("skips disk identity lookups for ordinary CLI lint", async function () {
        const file = path.join(root, "Ordinary.groovy");
        fs.writeFileSync(file, withSemicolon);
        const args = [process.execPath, cli, "--no-insight", "--failon", "none", "--output", "none",
            "--serverport", String(server.port), "--rulesets", "UnnecessarySemicolon", file];
        const realpath = fs.promises.realpath;
        const lookups = [];
        fs.promises.realpath = async (name, ...args) => {
            if (name === root || name === file) lookups.push(name);
            return realpath(name, ...args);
        };
        try {
            const instance = await new NpmGroovyLint(args, { origin: "index" }).run();
            assert.equal(instance.status, 0);
            assert.equal(instance.outputString, "");
            assert.deepEqual(instance.lintResult.files[file].errors.map(({ rule }) => rule), ["UnnecessarySemicolon"]);
            assertNoFixes(instance.lintResult);
            assert.deepEqual(lookups, []);
            assert.equal(fs.readFileSync(file, "utf8"), withSemicolon);
        } finally {
            fs.promises.realpath = realpath;
        }
    });

    it("retains default disk writes without verifier requests or staging", async function () {
        const file = path.join(root, "Default.groovy");
        fs.writeFileSync(file, withSemicolon);
        await withSyntax(unexpectedSyntax, async () => {
            const instance = await newLinter({
                files: path.basename(file), fix: true, validatesyntax: undefined, rulesets: "UnnecessarySemicolon", rules: {},
            }).run();
            assert.equal(instance.status, 0);
            assert.equal(instance.outputString, "");
            assert.equal(instance.lintResult.files[file].updatedSource, withoutSemicolon);
            assert.deepEqual(instance.lintResult.summary.fixedRules, { UnnecessarySemicolon: 1 });
        });
        assert.equal(fs.readFileSync(file, "utf8"), withoutSemicolon);
        assert.deepEqual(fs.readdirSync(tmp, { recursive: true }), []);
    });

    function runCli(cwd, args, input) {
        const { error, status, stdout, stderr } = spawnSync(process.execPath, [cli, "--no-insight", ...args], {
            cwd, input, encoding: "utf8", timeout: 120000,
        });
        assert.ifError(error);
        assert.equal(stderr, "");
        assert.equal(status, 0, stdout);
        assertNoStagedFiles();
        return stdout;
    }

    function fixFiles(project, ...args) {
        const flags = ["--fix", "--validatesyntax", "--nolintafter", "--failon", "none", "--output", "json"];
        return JSON.parse(runCli(project, [...flags, ...args]));
    }

    it("returns unchanged stdin bytes without a dedicated original syntax check", function () {
        const args = ["--format", "--validatesyntax", "--no-parse", "--nolintafter", "--failon", "none", "--serverport", String(server.port), "-"];
        assert.equal(runCli(root, args, brokenOriginal), brokenOriginal);
    });

    for (const validatesyntax of [false, true]) {
        it(`returns ${validatesyntax ? "verified bytes exactly" : "the default trailing newline"} on successful stdin formatting`, function () {
            const flags = validatesyntax ? ["--validatesyntax"] : [];
            const args = ["--format", ...flags, "--nolintafter", "--serverport", String(server.port), "--rulesets", "UnnecessarySemicolon", "-"];
            assert.equal(runCli(root, args, "println 'ok';\n"), withoutSemicolon + (validatesyntax ? "" : "\n"));
        });
    }

    it("publishes triggered indentation and its sibling with --noserver", function () {
        const project = fs.mkdtempSync(path.join(root, "direct-trigger-"));
        const file = path.join(project, "Sample.groovy");
        const peer = path.join(project, "Peer.groovy");
        fs.writeFileSync(file, original);
        fs.writeFileSync(peer, withSemicolon);
        fs.writeFileSync(path.join(project, ".groovylintrc.json"), JSON.stringify({ rules: { Indentation: { spacesPerIndentLevel: 2 } } }));
        const { files, summary } = fixFiles(project, "--noserver", "--rulesets", "IfStatementBraces,UnnecessarySemicolon", "Sample.groovy", "Peer.groovy");
        assert.equal(fs.readFileSync(file, "utf8"), secondPass);
        assert.equal(files[file].updatedSource, secondPass);
        assert.equal(fs.readFileSync(peer, "utf8"), withoutSemicolon);
        assert.equal(files[peer].updatedSource, withoutSemicolon);
        assert.deepEqual(summary.fixedRules, { IfStatementBraces: 1, UnnecessarySemicolon: 1 });
        assert.equal(summary.totalRemainingNumber, 0);
    });

    it("publishes the canonical file through an alias with default parsing", function () {
        const project = fs.mkdtempSync(path.join(root, "parsed-link-"));
        const file = path.join(project, "Actual.groovy");
        const alias = path.join(project, "Alias.groovy");
        fs.writeFileSync(file, withSemicolon);
        fs.symlinkSync(path.basename(file), alias, "file");
        const { files, summary } = fixFiles(project, "--serverport", String(server.port), "--rulesets", "UnnecessarySemicolon", "Alias.groovy");
        assert.deepEqual(Object.keys(files), [file]);
        assert.equal(files[file].updatedSource, withoutSemicolon);
        assert.equal(summary.totalFilesLinted, 1);
        assert.deepEqual(summary.fixedRules, { UnnecessarySemicolon: 1 });
        assert.equal(summary.totalRemainingNumber, 0);
        assert.equal(fs.readFileSync(file, "utf8"), withoutSemicolon);
        assert.equal(fs.readlinkSync(alias), path.basename(file));
    });

    for (const noserver of [false, true]) {
        it(`uses canonical file identity and honors whitespace-padded exclusions (${noserver ? "--noserver" : "server"})`, function () {
            const project = path.join(root, noserver ? "links-direct" : "links-server");
            fs.mkdirSync(path.join(project, "dir"), { recursive: true });
            const actual = path.join(project, "Actual.groovy");
            const alias = path.join(project, "Alias.groovy");
            const skippedAlias = path.join(project, "dir", "Skip.groovy");
            const excluded = [path.join(project, "dir", "Invalid.groovy"), path.join(project, "Other.groovy")];
            fs.writeFileSync(actual, withSemicolon);
            for (const file of excluded) fs.writeFileSync(file, brokenOriginal);
            fs.symlinkSync("Actual.groovy", alias, "file");
            fs.symlinkSync("Invalid.groovy", skippedAlias, "file");
            const transport = noserver ? ["--noserver"] : ["--serverport", String(server.port)];
            const { files, summary } = fixFiles(
                project, "--no-parse", ...transport, "--rulesets", "UnnecessarySemicolon",
                "--ignorepattern", "dir/Skip.groovy, Other.groovy", "Alias.groovy", "dir/Skip.groovy", "Other.groovy",
            );
            assert.equal(fs.readFileSync(actual, "utf8"), withoutSemicolon);
            assert.equal(fs.readlinkSync(alias), "Actual.groovy");
            assert.equal(fs.readlinkSync(skippedAlias), "Invalid.groovy");
            for (const file of excluded) assert.equal(fs.readFileSync(file, "utf8"), brokenOriginal);
            assert.deepEqual(Object.keys(files), [actual]);
            assert.equal(files[actual].updatedSource, withoutSemicolon);
            assert.equal(summary.totalFilesLinted, 1);
            assert.equal(summary.totalFoundNumber, 1);
            assert.equal(summary.totalFixedNumber, 1);
            assert.equal(summary.totalRemainingNumber, 0);
            assert.deepEqual(summary.fixedRules, { UnnecessarySemicolon: 1 });
        });
    }

    for (const name of ["OldDir/Child.groovy", "Loop.groovy"]) {
        it(`preserves file-not-found errors when an explicit path stops resolving: ${name}`, async function () {
            const project = fs.mkdtempSync(path.join(root, "unresolved-"));
            const file = path.join(project, name);
            const peer = path.join(project, "Peer.groovy");
            const parent = path.join(project, "OldDir");
            const loop = path.join(project, "Loop.groovy");
            fs.writeFileSync(peer, withSemicolon);
            fs.writeFileSync(parent, withSemicolon);
            fs.symlinkSync("Loop.groovy", loop, "file");

            const codeNarcArgs = [`-basedir=${project}`, "-report=json:stdout"];
            const fileList = [file, peer];
            const response = await fetch(`http://127.0.0.1:${server.port}/request`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ codeNarcArgs, fileList, parallelism: 1 }),
            });
            const body = await response.json();
            const direct = await runJar(["--parallelism", "1", ...fileList.flatMap((f) => ["--file", f]), ...codeNarcArgs]);
            assert.equal(response.status, 404, body.errorMessage);
            assert.equal(body.exceptionType, "java.io.FileNotFoundException");
            assert.ok(body.errorMessage.startsWith(file));
            assert.equal(direct.status, 1);
            assert.equal(direct.stdout, "");
            assert.ok(direct.stderr.includes(`AnalyzerException: Unable to find input file: ${name}`), direct.stderr);
            assert.equal(fs.readFileSync(peer, "utf8"), withSemicolon);
            assert.equal(fs.readFileSync(parent, "utf8"), withSemicolon);
            assert.equal(fs.readlinkSync(loop), "Loop.groovy");
        });
    }

    it("preserves directory matches through symlinks to both internal and external sources", async function () {
        const project = fs.mkdtempSync(path.join(root, "scan-links-"));
        const links = new Map([
            [path.join(project, "Alias.groovy"), path.join(root, "External.groovy")],
            [path.join(project, "Local.groovy"), path.join(project, "Internal.txt")],
        ]);
        for (const [alias, target] of links) {
            fs.writeFileSync(target, withSemicolon);
            fs.symlinkSync(target, alias, "file");
        }
        const instance = await newLinter({ path: project, files: "**/*.groovy", fix: true, rulesets: "UnnecessarySemicolon", rules: {} }).run();
        assert.equal(instance.status, 0);
        assert.equal(instance.outputString, "");
        assert.equal(instance.lintResult.summary.totalFilesLinted, 2);
        assert.equal(instance.lintResult.summary.totalFixedNumber, 2);
        assert.deepEqual(instance.fileList.toSorted(), [...links.keys()]);
        assert.deepEqual(Object.keys(instance.lintResult.files).sort(), [...links.keys()]);
        for (const [alias, target] of links) {
            assert.equal(instance.lintResult.files[alias].updatedSource, withoutSemicolon);
            assert.equal(fs.readFileSync(target, "utf8"), withoutSemicolon);
            assert.equal(fs.readlinkSync(alias), target);
        }
    });

    it("publishes writable siblings before reporting a file write error", async function () {
        const project = fs.mkdtempSync(path.join(root, "write-error-"));
        const files = ["A.groovy", "B.groovy", "C.groovy"].map((name) => path.join(project, name));
        const [unwritable, writable, rejected] = files;
        for (const file of files) fs.writeFileSync(file, withSemicolon);
        const target = await fs.promises.realpath(unwritable);
        const error = Object.assign(new Error("Permission denied"), { code: "EACCES", path: target });
        const respond = (sources) => sources.map(({ id, text }) => ({
            id,
            status: id === rejected && text === withoutSemicolon ? "unavailable" : "valid",
        }));
        const write = fs.promises.writeFile;
        fs.promises.writeFile = async (file, ...args) => {
            if (file === target) throw error;
            return write(file, ...args);
        };
        try {
            const linter = newLinter({ _: files, path: project, fix: true, rulesets: "UnnecessarySemicolon", rules: {} });
            await withSyntax(respond, () => assert.rejects(linter.run(), (actual) => actual === error));
            assert.equal(fs.readFileSync(unwritable, "utf8"), withSemicolon);
            assert.equal(fs.readFileSync(writable, "utf8"), withoutSemicolon);
            assert.equal(fs.readFileSync(rejected, "utf8"), withSemicolon);
            const failed = linter.lintResult.files[unwritable];
            const saved = linter.lintResult.files[writable];
            assert(!Object.hasOwn(failed, "updatedSource"));
            assert.notEqual(failed.errors[0].fixed, true);
            assert.equal(saved.updatedSource, withoutSemicolon);
            assert.equal(saved.errors[0].fixed, true);
            assert.deepEqual(linter.fixer.fixedErrorsIds, [saved.errors[0].id]);
            const err = rejection(linter.lintResult.files[rejected]);
            assert.deepEqual(err.fixValidation, { stage: "candidate", reason: "unavailable" });
        } finally {
            fs.promises.writeFile = write;
        }
    });

    for (const retry of [false, true]) {
        it(`applies successive selected IDs to the last accepted inline source${retry ? " after rejection" : ""}`, async function () {
            const instance = await newLinter({ source: withSemicolon.repeat(2), rulesets: "UnnecessarySemicolon", rules: {} }).run();
            const [first, second] = instance.lintResult.files[0].errors;
            await instance.fixErrors([first.id], { nolintafter: true });
            assert.equal(instance.status, 0);
            assert.equal(instance.outputString, "");
            assert.equal(instance.lintResult.files[0].updatedSource, withoutSemicolon + withSemicolon);
            assert.deepEqual(instance.lintResult.summary.fixedRules, { UnnecessarySemicolon: 1 });
            assert.equal(instance.lintResult.summary.totalRemainingNumber, 1);
            if (retry) {
                await withSyntax(unavailable, () => instance.fixErrors([second.id], { nolintafter: true }));
                assert.equal(instance.status, 1);
                assert.equal(instance.outputString, "");
                const entry = instance.lintResult.files[0];
                assert(!Object.hasOwn(entry, "updatedSource"));
                assert.deepEqual(entry.errors.find(({ fixValidation }) => fixValidation).fixValidation, { stage: "candidate", reason: "unavailable" });
                assert.equal(entry.errors.find(({ id }) => id === first.id).fixed, true);
                assert.notEqual(entry.errors.find(({ id }) => id === second.id).fixed, true);
                assert.deepEqual(instance.lintResult.summary.fixedRules, { UnnecessarySemicolon: 1 });
            }
            await instance.fixErrors([second.id], { nolintafter: true });
            assert.equal(instance.status, 0);
            assert.equal(instance.outputString, "");
            assert.equal(instance.lintResult.files[0].updatedSource, withoutSemicolon.repeat(2));
            assert.deepEqual(instance.lintResult.files[0].errors.map(({ id, fixed }) => [id, fixed]), [[first.id, true], [second.id, true]]);
            assert.deepEqual(instance.lintResult.summary.fixedRules, { UnnecessarySemicolon: 2 });
            assert.equal(instance.lintResult.summary.totalFixedNumber, 2);
            assert.equal(instance.lintResult.summary.totalRemainingNumber, 0);
            assertNoStagedFiles();
        });
    }

    it("refreshes diagnostics when fixErrors has no IDs and makes no changes", async function () {
        const file = path.join(root, "Refresh.groovy");
        fs.writeFileSync(file, withSemicolon);
        const instance = await newLinter({ _: [file], rulesets: "UnnecessarySemicolon", rules: {}, fixrules: "IfStatementBraces" }).run();
        assert.equal(instance.lintResult.files[file].errors[0].rule, "UnnecessarySemicolon");
        fs.writeFileSync(file, withoutSemicolon);
        await instance.fixErrors(undefined, { nolintafter: false });
        assert.equal(instance.status, 0);
        assert.equal(instance.outputString, "");
        assertNoFixes(instance.lintResult);
        assert.deepEqual(instance.lintResult.files[file].errors, []);
        assert.equal(instance.lintResult.summary.totalRemainingNumber, 0);
        assert.equal(fs.readFileSync(file, "utf8"), withoutSemicolon);
    });

    it("validates only the files owning the requested API error IDs", async function () {
        const project = path.join(root, "targeted");
        fs.mkdirSync(project);
        const file = path.join(project, "A.groovy");
        const unrelated = path.join(project, "Unrelated.groovy");
        fs.writeFileSync(file, withSemicolon);
        fs.writeFileSync(unrelated, brokenOriginal);
        const instance = await newLinter({ path: project, files: "*.groovy", rules: { UnnecessarySemicolon: { severity: "info" } }, validatesyntax: false }).run();
        assert.equal(instance.status, 0);
        const originalUnrelated = structuredClone(instance.lintResult.files[unrelated]);
        const { id } = instance.lintResult.files[file].errors.find(({ rule }) => rule === "UnnecessarySemicolon");
        const checked = [];
        await withSyntax((sources) => {
            checked.push(...sources.map(({ id, text }) => [id, text]));
            return sources.map(({ id }) => ({ id, status: "valid" }));
        }, () => instance.fixErrors([id], { nolintafter: true, validatesyntax: true }));
        assert.deepEqual(checked, [[file, withoutSemicolon]]);
        assert.equal(instance.status, 0, JSON.stringify(instance.lintResult));
        assert.equal(instance.outputString, "");
        assert.equal(fs.readFileSync(file, "utf8"), withoutSemicolon);
        assert.equal(instance.lintResult.files[file].updatedSource, withoutSemicolon);
        assert.equal(fs.readFileSync(unrelated, "utf8"), brokenOriginal);
        assert.deepEqual(instance.lintResult.files[unrelated], originalUnrelated);
        assert.equal(instance.lintResult.summary.totalFoundNumber, 1);
        assert.equal(instance.lintResult.summary.totalFixedNumber, 1);
        assert.equal(instance.lintResult.summary.totalRemainingNumber, 0);
        assert.deepEqual(instance.lintResult.summary.fixedRules, { UnnecessarySemicolon: 1 });
        assertNoStagedFiles();
    });

    async function lintPair(validatesyntax, origin) {
        const project = fs.mkdtempSync(path.join(root, "pair-"));
        const files = ["A.groovy", "B.groovy"].map((name) => path.join(project, name));
        for (const file of files) fs.writeFileSync(file, withSemicolon);
        const instance = await newLinter({ _: files, path: project, rulesets: "UnnecessarySemicolon", rules: {}, validatesyntax }, origin).run();
        const [file, peer] = files;
        const { id } = instance.lintResult.files[file].errors[0];
        const untouched = structuredClone(instance.lintResult.files[peer]);
        return { instance, file, peer, id, untouched };
    }

    for (const origin of [undefined, "editor"]) {
        it(`rejects a selected regular file replaced by a symlink after lint (${origin ?? "default"})`, async function () {
            const { instance, file, peer, id, untouched } = await lintPair(false, origin);
            fs.unlinkSync(file);
            fs.symlinkSync(path.basename(peer), file, "file");
            await instance.fixErrors([id], { validatesyntax: true, nolintafter: true });
            assert.equal(fs.readFileSync(peer, "utf8"), withSemicolon);
            assert.equal(fs.readlinkSync(file), path.basename(peer));
            assert.deepEqual(rejectedRun(instance, file).fixValidation, { stage: "candidate", reason: "unavailable" });
            assert.deepEqual(instance.lintResult.files[peer], untouched);
            assertNoStagedFiles();
        });
    }

    for (const retarget of [false, true]) {
        it(`rejects a selected ID when its link is ${retarget ? "retargeted" : "removed"} after lint`, async function () {
            const project = fs.mkdtempSync(path.join(root, "link-"));
            const [file, alias, peer] = ["Actual", "Alias", "Other"].map((name) => path.join(project, `${name}.groovy`));
            fs.writeFileSync(file, withSemicolon);
            fs.writeFileSync(peer, withSemicolon);
            fs.symlinkSync(path.basename(file), alias, "file");
            const instance = await newLinter({ _: [alias], path: project, rulesets: "UnnecessarySemicolon", rules: {} }).run();
            const { id } = instance.lintResult.files[file].errors[0];
            fs.unlinkSync(alias);
            if (retarget) fs.symlinkSync(path.basename(peer), alias, "file");
            await instance.fixErrors([id], { nolintafter: true });
            assert.deepEqual(rejectedRun(instance, file).fixValidation, { stage: "candidate", reason: "unavailable" });
            assert.equal(fs.readFileSync(file, "utf8"), withSemicolon);
            assert.equal(fs.readFileSync(peer, "utf8"), withSemicolon);
            assertNoStagedFiles();
        });
    }

    for (const missing of [true, false]) {
        it(`rejects ${missing ? "a missing selected file" : "malformed UTF-8"} without fixing its explicit peer`, async function () {
            const { instance, file, peer, id, untouched } = await lintPair(true);
            const bytes = Buffer.concat([Buffer.from(withSemicolon + "// "), Buffer.from([0xff])]);
            if (missing) fs.unlinkSync(file);
            else fs.writeFileSync(file, bytes);
            await instance.fixErrors([id], { nolintafter: true });
            assert.deepEqual(rejectedRun(instance, file).fixValidation, { stage: "candidate", reason: "unavailable" });
            if (missing) assert(!fs.existsSync(file));
            else assert.deepEqual(fs.readFileSync(file), bytes);
            assert.deepEqual(instance.lintResult.files[peer], untouched);
            assert.equal(fs.readFileSync(peer, "utf8"), withSemicolon);
            assertNoStagedFiles();
        });
    }

    it("refreshes the selected sibling when another selected input is missing", async function () {
        const project = fs.mkdtempSync(path.join(root, "missing-control-"));
        const files = ["Missing", "Eligible", "Unselected"].map((name) => path.join(project, `${name}.groovy`));
        const [missing, eligible, peer] = files;
        for (const file of [missing, peer]) fs.writeFileSync(file, withSemicolon);
        fs.writeFileSync(eligible, ["if (ok)", "    go()", withSemicolon].join(os.EOL));
        const instance = await newLinter({ _: files, path: project, rulesets: "IfStatementBraces,UnnecessarySemicolon", rules: {} }).run();
        const untouched = structuredClone(instance.lintResult.files[peer]);
        const braces = instance.lintResult.files[eligible].errors.find(({ rule }) => rule === "IfStatementBraces");
        const missingId = instance.lintResult.files[missing].errors[0].id;
        fs.unlinkSync(missing);
        await instance.fixErrors([braces.id, missingId], { nolintafter: false });
        assert.equal(instance.status, 1);
        assert.equal(instance.outputString, "");
        const { files: results, summary } = instance.lintResult;
        const expected = ["if (ok) {", "    go()", "}", withSemicolon].join(os.EOL);
        assert.equal(fs.readFileSync(eligible, "utf8"), expected);
        assert.equal(results[eligible].updatedSource, expected);
        const remaining = results[eligible].errors.find(({ rule }) => rule === "UnnecessarySemicolon");
        assert.equal(remaining.line, 4);
        assert.equal(remaining.range.start.line, 4);
        assert.equal(results[eligible].errors.find(({ id }) => id === braces.id).fixed, true);
        assert.deepEqual(rejection(results[missing]).fixValidation, { stage: "candidate", reason: "unavailable" });
        assert(!fs.existsSync(missing));
        assert.deepEqual(results[peer], untouched);
        assert.equal(fs.readFileSync(peer, "utf8"), withSemicolon);
        assert.deepEqual(summary.fixedRules, { IfStatementBraces: 1 });
        assert.equal(summary.totalRemainingNumber, 4);
        assert.deepEqual(instance.fixer.updatedLintResult.files, results);
        assertNoStagedFiles();
    });

    it("keeps fixed and rejected IDs distinct from active peers after control lint", async function () {
        const project = fs.mkdtempSync(path.join(root, "control-ids-"));
        const [fixedFile, active, rejectedFile, peerFile] = ["A", "B", "C", "D"].map((name) => path.join(project, `${name}.groovy`));
        const peer = 'String str = "lelamanul"' + os.EOL;
        for (const file of [fixedFile, active]) fs.writeFileSync(file, withSemicolon);
        fs.writeFileSync(rejectedFile, original);
        fs.writeFileSync(peerFile, peer);
        const linter = await newLinter({
            path: project, files: "*.groovy", rules: {},
            rulesets: "UnnecessarySemicolon,IfStatementBraces,UnnecessaryGString", nolintafter: false,
        }).run();
        const errorId = (file, rule) => linter.lintResult.files[file].errors.find((err) => err.rule === rule).id;
        const respond = (sources) => sources.map(({ id, text }) => ({
            id, status: id === rejectedFile && text !== original ? "unavailable" : "valid",
        }));
        await withSyntax(respond, async () => {
            await linter.fixErrors([errorId(fixedFile, "UnnecessarySemicolon"), errorId(rejectedFile, "IfStatementBraces")]);
            assert.deepEqual(linter.fixer.updatedLintResult.files[rejectedFile], linter.lintResult.files[rejectedFile]);
            const rejected = errorId(rejectedFile, "IfStatementBraces");
            const other = errorId(peerFile, "UnnecessaryGString");
            await linter.fixErrors([rejected], { nolintafter: true });
            assert.equal(fs.readFileSync(peerFile, "utf8"), peer);
            assert.notEqual(rejected, other);
            assert.equal(fs.readFileSync(rejectedFile, "utf8"), original);
            assert.equal(fs.readFileSync(fixedFile, "utf8"), withoutSemicolon);
            const fixed = structuredClone(linter.lintResult.files[fixedFile]);
            fs.unlinkSync(fixedFile);
            await linter.fixErrors([errorId(active, "UnnecessarySemicolon")], { nolintafter: true });
            assert.deepEqual(linter.lintResult.files[fixedFile], fixed);
            assert.equal(fs.readFileSync(active, "utf8"), withoutSemicolon);
            assert(!fs.existsSync(fixedFile));
        });
    });

    it("keeps CodeNarc XML output report-only even when --fix is present", function () {
        const project = path.join(root, "report-only");
        fs.mkdirSync(project);
        const valid = path.join(project, "Valid.groovy");
        const invalid = path.join(project, "Invalid.groovy");
        fs.writeFileSync(valid, withSemicolon);
        fs.writeFileSync(invalid, brokenOriginal);
        const stdout = runCli(project, [
            "--fix", "--validatesyntax", "--no-parse", "--nolintafter", "--failon", "none", "--output", "xml",
            "--serverport", String(server.port), "--rulesets", "UnnecessarySemicolon", "Valid.groovy", "Invalid.groovy",
        ]);
        assert.equal(stdout, "");
        assert.match(fs.readFileSync(path.join(root, "xml"), "utf8"), /UnnecessarySemicolon/);
        assert.equal(fs.readFileSync(valid, "utf8"), withSemicolon);
        assert.equal(fs.readFileSync(invalid, "utf8"), brokenOriginal);
    });

    for (const mode of ["full fix", "fixErrors with IDs", "fixErrors without IDs"]) {
        it(`rejects an unavailable final candidate in ${mode}`, async function () {
            const full = mode === "full fix";
            const name = "nested/Selected.groovy";
            const file = path.join(root, name);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, original);
            const instance = newLinter({ files: name, fix: full, fixrules: "IfStatementBraces" });
            let ids;
            if (!full) {
                await instance.run();
                assert.equal(instance.status, 0);
                if (mode === "fixErrors with IDs") ids = [instance.lintResult.files[file].errors.find(({ rule }) => rule === "IfStatementBraces").id];
            }
            const checked = [];
            const observedOriginals = [];
            await withSyntax((sources) => {
                checked.push(...sources);
                observedOriginals.push(fs.readFileSync(file, "utf8"));
                return sources.map(({ id, text }) => ({ id, status: text === original ? "valid" : "unavailable" }));
            }, () => full ? instance.run() : instance.fixErrors(ids, { nolintafter: true }));
            assert.deepEqual(checked.map(({ name, text }) => [name, text]), [[name, full ? secondPass : firstPass]]);
            assert.deepEqual(observedOriginals, [original]);
            const err = rejectedRun(instance, file);
            assert.equal(err.line, 0);
            assert.deepEqual(err.fixValidation, { stage: "candidate", reason: "unavailable" });
            assert.equal(fs.readFileSync(file, "utf8"), original);
            assertNoStagedFiles();
        });
    }

    async function lintRejectedCandidate(file, { output, failSave }) {
        fs.writeFileSync(file, withSemicolon);
        const respond = (sources) => sources.map(({ id, text, path: staged }) => {
            if (text === withSemicolon) return { id, status: "valid" };
            if (failSave) {
                fs.unlinkSync(staged); // The verifier saw these bytes, but the diagnostic copy is gone.
                setTmp(file); // An existing regular file is not a temporary directory.
            }
            return { id, status: "syntax_error", line: 1, column: 3 };
        });
        try {
            const linter = newLinter({ files: path.basename(file), fix: true, output, rules: { UnnecessarySemicolon: { severity: "info" } } });
            return await withSyntax(respond, () => linter.run());
        } finally {
            setTmp(tmp);
        }
    }

    it("keeps a syntax rejection when the temporary candidate cannot be saved", async function () {
        const file = path.join(root, "KeepOriginal.groovy");
        const instance = await lintRejectedCandidate(file, { output: "none", failSave: true });
        const err = rejectedRun(instance, file);
        assert.equal(err.line, 0);
        assert.deepEqual(err.fixValidation, { stage: "candidate", reason: "syntax_error", line: 1, column: 3 });
        assert.equal(err.msg, "Invalid Groovy syntax in the candidate source (line 1, column 3). The original source is unchanged. Could not save the rejected candidate to a temporary file.");
        assert.equal(fs.readFileSync(file, "utf8"), withSemicolon);
        assertNoStagedFiles();
    });

    for (const failSave of [false, true]) {
        it(`reports a candidate rejection at file level in SARIF ${failSave ? "without" : "with"} a saved copy`, async function () {
            const file = path.join(root, "Rejected.groovy");
            const { status, lintResult, outputString } = await lintRejectedCandidate(file, { output: "sarif", failSave });
            assert.equal(status, 1);
            assertNoFixes(lintResult);
            assert.equal(fs.readFileSync(file, "utf8"), withSemicolon);
            const err = rejection(lintResult.files[file]);
            if (failSave) assert(!Object.hasOwn(err.fixValidation, "candidatePath"));
            else assert.equal(fs.readFileSync(err.fixValidation.candidatePath, "utf8"), withoutSemicolon);

            const [run] = JSON.parse(outputString).runs;
            const results = run.results.filter(({ ruleId }) => ruleId === "NglFixValidationError");
            assert.equal(results.length, 1);
            const [result] = results;
            assert.match(result.message.text, /Invalid Groovy syntax in the candidate source \(line 1, column 3\)/);
            assert.equal(result.locations.length, 1);
            const { physicalLocation } = result.locations[0];
            assert.equal(physicalLocation.artifactLocation.uri, path.relative(process.cwd(), file));
            assert(!Object.hasOwn(physicalLocation, "region"));
        });
    }

    it("keeps editor changes made while the candidate is verified", async function () {
        const file = path.join(root, "Edited.groovy");
        fs.writeFileSync(file, original);
        const edited = original.replace("x = 1", "x = 9");
        const instance = await withSyntax((sources) => {
            if (sources[0].text === secondPass) fs.writeFileSync(file, edited);
            return sources.map(({ id }) => ({ id, status: "valid" }));
        }, () => newLinter({ files: path.basename(file), fix: true, fixrules: "IfStatementBraces" }).run());
        assert.equal(fs.readFileSync(file, "utf8"), edited);
        const err = rejectedRun(instance, file);
        assert.deepEqual(err.fixValidation, { stage: "candidate", reason: "unavailable" });
        assert.equal(err.msg, "Could not save fixes because the file changed or could not be read. No fixes were written.");
        assert.deepEqual(fs.readdirSync(tmp, { recursive: true }), []);
    });

    it("validates a replacement source under its selected disk identity and saves there", async function () {
        const file = path.join(root, "Replacement.groovy");
        fs.writeFileSync(file, original);
        const instance = await newLinter({ files: path.basename(file) }).run();
        const { id } = instance.lintResult.files[file].errors.find(({ rule }) => rule === "IfStatementBraces");
        const source = original.replace("x = 1", "x = 2");
        const expected = ["class Sample {", "void runTask() {", "    if (a == 2) {", "      x = 2", "    }", "}", "}", ""].join(os.EOL);
        const checked = [];
        await withSyntax((sources) => {
            checked.push(...sources.map(({ id, text }) => [id, text]));
            return sources.map(({ id }) => ({ id, status: "valid" }));
        }, () => instance.fixErrors([id], { source, nolintafter: true }));
        assert.deepEqual(checked, [[file, expected]]);
        assert.equal(fs.readFileSync(file, "utf8"), expected);
        assert.deepEqual(Object.keys(instance.lintResult.files), [file]);
        assert.equal(instance.lintResult.files[file].updatedSource, expected);
        assert.deepEqual(instance.lintResult.summary.fixedRules, { IfStatementBraces: 1 });
        assert.equal(instance.status, 0);
        assert.equal(instance.outputString, "");
    });

    it("retries on the same instance and clears only reattempted validation diagnostics", async function () {
        const files = ["RetryA.groovy", "RetryB.groovy"].map((name) => path.join(root, name));
        for (const file of files) fs.writeFileSync(file, original);
        const instance = await newLinter({ files: "Retry*.groovy", fixrules: "IfStatementBraces" }).run();
        const ids = files.map((file) => instance.lintResult.files[file].errors.find(({ rule }) => rule === "IfStatementBraces").id);
        await withSyntax(unavailable, async () => {
            await instance.fixErrors(ids, { nolintafter: true });
            await instance.fixErrors([ids[0]], { nolintafter: true });
        });
        assert.equal(instance.status, 1);
        assertNoFixes(instance.lintResult);
        for (const file of files) {
            assert.deepEqual(rejection(instance.lintResult.files[file]).fixValidation, { stage: "candidate", reason: "unavailable" });
        }
        const untouched = structuredClone(instance.lintResult.files[files[1]]);
        await instance.fixErrors([ids[0]], { nolintafter: true });
        assert.deepEqual(instance.lintResult.files[files[1]], untouched);
        assert.equal(fs.readFileSync(files[1], "utf8"), original);
        assert.equal(instance.status, 1);
        await instance.fixErrors([ids[1]], { nolintafter: true });
        assert.equal(instance.status, 0);
        assert.equal(instance.outputString, "");
        assert.deepEqual(instance.lintResult.summary.fixedRules, { IfStatementBraces: 2 });
        for (const file of files) {
            assert.equal(fs.readFileSync(file, "utf8"), firstPass);
            assert(instance.lintResult.files[file].errors.every(({ fixValidation }) => !fixValidation));
        }
    });

    for (const scenario of ["disk", "inline", "cancelled"]) {
        it(`handles an unsuccessful second pass (${scenario})`, async function () {
            const inline = scenario === "inline";
            const cancelled = scenario === "cancelled";
            const project = fs.mkdtempSync(path.join(root, "second-pass-"));
            const failed = inline ? "0" : path.join(project, "Triggered.groovy");
            const peer = path.join(project, "Peer.groovy");
            if (!inline) {
                fs.writeFileSync(failed, original);
                fs.writeFileSync(peer, withSemicolon);
            }
            const call = NpmGroovyLint.prototype.callCodeNarc;
            const passes = [];
            NpmGroovyLint.prototype.callCodeNarc = async function () {
                if (this.origin === "fixAgainAfterFix") {
                    passes.push(this.origin);
                    this.status = cancelled ? 9 : 2;
                    return false;
                }
                if (this.origin === "lintAgainAfterFix") passes.push(this.origin);
                return call.call(this);
            };
            try {
                const instance = newLinter({
                    ...(inline ? { source: original } : { path: project, files: "*.groovy" }),
                    fix: true, nolintafter: false, fixrules: "IfStatementBraces,UnnecessarySemicolon",
                    rules: { IfStatementBraces: {}, UnnecessarySemicolon: {}, Indentation: { spacesPerIndentLevel: 2 } },
                });
                await withSyntax(inline || cancelled ? unexpectedSyntax : (sources) => {
                    assert.deepEqual(sources.map(({ id }) => id), [peer]);
                    return [{ id: peer, status: "valid" }];
                }, () => instance.run());
                assert.equal(instance.status, cancelled ? 9 : 1);
                assert.equal(instance.outputString, "");
                assert.deepEqual(passes, inline || cancelled ? ["fixAgainAfterFix"] : ["fixAgainAfterFix", "lintAgainAfterFix"]);
                assert.deepEqual(rejection(instance.lintResult.files[failed]).fixValidation, { stage: "candidate", reason: "unavailable" });
                if (cancelled) {
                    assert.equal(fs.readFileSync(failed, "utf8"), original);
                    assert.equal(fs.readFileSync(peer, "utf8"), withSemicolon);
                    assertNoFixes(instance.lintResult);
                } else if (inline) {
                    assertNoFixes(instance.lintResult);
                } else {
                    assert.equal(fs.readFileSync(failed, "utf8"), original);
                    assert.equal(fs.readFileSync(peer, "utf8"), withoutSemicolon);
                    assert.deepEqual(instance.lintResult.summary.fixedRules, { UnnecessarySemicolon: 1 });
                }
                assertNoStagedFiles();
            } finally {
                NpmGroovyLint.prototype.callCodeNarc = call;
            }
        });
    }

    it("isolates a failed staging write from triggered and single-pass peers", async function () {
        const project = fs.mkdtempSync(path.join(root, "stage-"));
        const [failed, triggered, simple] = ["Failed.groovy", "Triggered.groovy", "Simple.groovy"].map((name) => path.join(project, name));
        for (const file of [failed, triggered]) fs.writeFileSync(file, original);
        fs.writeFileSync(simple, withSemicolon);
        const realFetch = globalThis.fetch;
        const passes = [];
        globalThis.fetch = (url, opts) => {
            if (String(url).endsWith("/request")) passes.push(JSON.parse(opts.body).fileList);
            return realFetch(url, opts);
        };
        const write = fs.promises.writeFile;
        fs.promises.writeFile = async (file, ...args) => {
            if (file !== failed && path.basename(file) === "Failed.groovy") {
                await write(file, "class Sample {");
                throw new Error("Cannot stage file");
            }
            return write(file, ...args);
        };
        try {
            const instance = await newLinter({
                path: project, files: "*.groovy", fix: true, fixrules: "IfStatementBraces,UnnecessarySemicolon",
                rules: { IfStatementBraces: {}, UnnecessarySemicolon: {}, Indentation: { spacesPerIndentLevel: 2 } },
            }).run();
            assert.equal(instance.status, 1);
            assert.equal(instance.outputString, "");
            assert.deepEqual(passes[1]?.map((file) => path.basename(file)).sort(), ["Simple.groovy", "Triggered.groovy"]);
            assert.deepEqual(rejection(instance.lintResult.files[failed]).fixValidation, { stage: "candidate", reason: "unavailable" });
            assert.deepEqual(instance.lintResult.summary.fixedRules, { IfStatementBraces: 1, UnnecessarySemicolon: 1 });
            assert.equal(fs.readFileSync(failed, "utf8"), original);
            assert.equal(fs.readFileSync(triggered, "utf8"), secondPass);
            assert.equal(fs.readFileSync(simple, "utf8"), withoutSemicolon);
            assertNoStagedFiles();
        } finally {
            globalThis.fetch = realFetch;
            fs.promises.writeFile = write;
        }
    });

    it("verifies the bytes from the formatter's control pass before publishing them", async function () {
        const name = "Layout.groovy";
        const file = path.join(root, name);
        const input = ["class Layout {", "    String tag() { 'layout' }", "}", ""].join(os.EOL);
        function configure(nolintafter, validatesyntax) {
            return newLinter({
                files: name, format: true, nolintafter, validatesyntax,
                rules: { ClassStartsWithBlankLine: {}, ConsecutiveBlankLines: {} },
            });
        }
        let firstRequest;
        const fetch = globalThis.fetch;
        // Duplicate a real diagnostic, as CodeNarc does for some enum classes in the Job DSL corpus.
        globalThis.fetch = async (url, options) => {
            const response = await fetch(url, options);
            if (!firstRequest || !String(url).endsWith("/request")) return response;
            firstRequest = false;
            const body = await response.json();
            const fileResult = body.jsonResult.packages.flatMap(({ files }) => files).find(({ name: reported }) => reported === name);
            const violation = fileResult.violations.find(({ ruleName }) => ruleName === "ClassStartsWithBlankLine");
            assert(violation);
            fileResult.violations.push(violation);
            return Response.json(body);
        };
        function run(nolintafter, validatesyntax) {
            firstRequest = true;
            return configure(nolintafter, validatesyntax).run();
        }
        try {
            const baseline = [];
            for (const nolintafter of [true, false]) {
                fs.writeFileSync(file, input);
                const instance = await run(nolintafter, false);
                assert.equal(instance.status, 0);
                assert.equal(instance.outputString, "");
                baseline.push(fs.readFileSync(file, "utf8"));
            }
            assert.notEqual(baseline[0], baseline[1], "the control pass must change the first-pass bytes");
            fs.writeFileSync(file, input);
            const checked = [];
            const instance = configure(false, true);
            await withSyntax((sources) => {
                assert.equal(fs.readFileSync(file, "utf8"), input);
                assert(!Object.hasOwn(instance.lintResult.files[file], "updatedSource"));
                assert(!Object.hasOwn(instance.fixer.updatedLintResult.files[file], "updatedSource"));
                checked.push(...sources.map(({ id, text }) => [id, text]));
                return sources.map(({ id }) => ({ id, status: "valid" }));
            }, async () => {
                firstRequest = true;
                await instance.run();
                assert.equal(instance.status, 0);
                assert.equal(instance.outputString, "");
                assert.deepEqual(checked, [[file, baseline[1]]]);
                assert.equal(fs.readFileSync(file, "utf8"), baseline[1]);
                assert.equal(instance.lintResult.files[file].updatedSource, baseline[1]);
                assertNoStagedFiles();
            });
        } finally {
            globalThis.fetch = fetch;
        }
    });

    it("still applies triggered indentation with the original rule configuration", async function () {
        const file = path.join(root, "Accepted.groovy");
        fs.writeFileSync(file, original);
        const instance = await newLinter({ files: path.basename(file), fix: true, fixrules: "IfStatementBraces" }).run();
        assert.equal(instance.status, 0);
        assert.equal(instance.outputString, "");
        assert.equal(fs.readFileSync(file, "utf8"), secondPass);
        assert.equal(instance.lintResult.files[file].updatedSource, secondPass);
        assert.equal(instance.lintResult.summary.fixedRules.IfStatementBraces, 1);
        assert(instance.lintResult.files[file].errors.every(({ fixValidation }) => fixValidation === undefined));
    });
});
