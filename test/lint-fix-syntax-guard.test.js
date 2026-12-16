import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startSyntaxServer } from "./helpers/syntax-verifier.js";

const cli = fileURLToPath(new URL("../lib/index.js", import.meta.url));
const rejected = "a/Sample.groovy";
const accepted = "b/Sample.groovy";
const excluded = "excluded/Excluded.groovy";
const originalA = [
    String.raw`if ((value ==~ /asd(12|34)/ || value ==~ /hola\(caracola/) &&`,
    "    total / count > 1 &&",
    "    enabled) return value",
    "nextStatement();",
    "",
].join(os.EOL);
const candidateA = [
    String.raw`if ((value ==~ /asd(12|34)/ || value ==~ /hola\(caracola/) && {`,
    "    total / count > 1 &&",
    "}",
    "    enabled) return value",
    "nextStatement()",
    "",
].join(os.EOL);
const originalB = ["println 'ok';", ""].join(os.EOL);
const fixedB = ["println 'ok'", ""].join(os.EOL);
const originalC = ["def = )", ""].join(os.EOL);
const config = JSON.stringify({
    rules: {
        IfStatementBraces: { severity: "warning" },
        UnnecessarySemicolon: { severity: "info" },
        // Isolate the brace fix and its in-pass ClosingBraceNotAlone trigger.
        Indentation: { enabled: false },
    },
});

function assertCandidate(file, tmp) {
    assert(path.isAbsolute(file), `Expected an absolute candidate path: ${file}`);
    const relative = path.relative(tmp, file);
    assert(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), file);
    assert(fs.lstatSync(file).isFile(), `Expected a retained candidate file: ${file}`);
    assert.deepEqual(fs.readFileSync(file), Buffer.from(candidateA));
    if (process.platform !== "win32") {
        let privatePath = false;
        for (let entry = file; entry !== tmp; entry = path.dirname(entry)) {
            privatePath ||= (fs.statSync(entry).mode & 0o077) === 0;
        }
        assert(privatePath, `Candidate must not be accessible to other users: ${file}`);
    }
}

function candidateFiles(tmp) {
    return fs.readdirSync(tmp, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name));
}

function assertJson(stdout, project, candidate) {
    const { files, summary } = JSON.parse(stdout);
    const a = files[path.join(project, rejected)];
    const b = files[path.join(project, accepted)];
    const c = files[path.join(project, excluded)];
    assert(a && b, "The report must identify both same-name files by their original paths");
    assert.deepEqual(c?.errors ?? [], []);
    assert(!Object.hasOwn(c ?? {}, "fixValidation"));
    assert(!Object.hasOwn(c ?? {}, "updatedSource"));
    assert(!Object.hasOwn(a, "updatedSource"));
    assert(!Object.hasOwn(a, "fixValidation"));
    assert.equal(b.updatedSource, fixedB);
    assert(!Object.hasOwn(b, "fixValidation"));
    assert.equal(b.errors.length, 1);
    assert.equal(b.errors[0].rule, "UnnecessarySemicolon");
    assert.equal(b.errors[0].fixed, true);
    assert.deepEqual(a.errors.map(({ rule }) => rule).sort(), ["IfStatementBraces", "NglFixValidationError", "UnnecessarySemicolon"]);
    assert(a.errors.every(({ fixed }) => fixed !== true));
    const diagnostic = a.errors.find(({ rule }) => rule === "NglFixValidationError");
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.line, 0, "A candidate error has no original source line");
    assert(!Object.hasOwn(diagnostic, "range"));
    const { stage, reason, candidatePath, line, column } = diagnostic.fixValidation;
    assert.equal(stage, "candidate");
    assert.equal(reason, "syntax_error");
    const candidateLine = candidateA.split(os.EOL)[line - 1];
    assert(Number.isInteger(line) && line >= 1 && candidateLine !== undefined, `Invalid candidate line: ${line}`);
    assert(
        Number.isInteger(column) && column >= 1 && column <= candidateLine.length + 1,
        `Invalid candidate column: ${column}`,
    );
    assert.equal(candidatePath, candidate);
    assert.equal(summary.totalFilesLinted, 2);
    assert.equal(summary.totalFoundNumber, 4);
    assert.equal(summary.totalFixedNumber, 1);
    assert.equal(summary.totalRemainingNumber, 3);
    assert.equal(summary.totalRemainingErrorNumber, 1);
    assert.deepEqual(summary.fixedRules, { UnnecessarySemicolon: 1 });
}

describe("Per-file fix syntax guard", function () {
    this.timeout(300000);

    it("returns exact original stdin bytes when direct Java rejects the candidate", function () {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ngl-stdin-rejection-")));
        try {
            fs.writeFileSync(path.join(root, ".groovylintrc.json"), config);
            const { error, status, stdout, stderr } = spawnSync(process.execPath, [
                cli, "--fix", "--validatesyntax", "--no-parse", "--nolintafter", "--failon", "none", "--no-insight",
                "--rulesets", "IfStatementBraces,UnnecessarySemicolon", "--noserver", "-",
            ], {
                cwd: root,
                env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root, NO_COLOR: "1" },
                input: originalA,
                encoding: "utf8",
                timeout: 120000,
            });
            assert.ifError(error);
            assert.equal(status, 1);
            assert.equal(stdout, originalA);
            assert.equal(stderr, "");
            const retained = candidateFiles(root).filter((file) => path.basename(file) !== ".groovylintrc.json");
            assert.equal(retained.length, 1);
            assertCandidate(retained[0], root);
        } finally {
            fs.rmSync(root, { force: true, recursive: true });
        }
    });

    for (const noserver of [false, true]) {
        it(`publishes valid files in mixed fix and format batches (${noserver ? "--noserver" : "server"})`, async function () {
            const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ngl-syntax-guard-")));
            let server;
            try {
                if (!noserver) server = await startSyntaxServer(root);
                const transport = server ? ["--serverport", String(server.port)] : ["--noserver"];
                const tmp = fs.mkdtempSync(path.join(root, "tmp-"));
                const project = path.join(root, "project");
                for (const file of [rejected, accepted, excluded]) {
                    fs.mkdirSync(path.join(project, path.dirname(file)), { recursive: true });
                }
                const configPath = path.join(project, ".groovylintrc.json");
                fs.writeFileSync(configPath, config);
                fs.writeFileSync(path.join(project, rejected), originalA);
                fs.writeFileSync(path.join(project, excluded), originalC);

                for (const [mode, output] of [["--fix", "json"], ["--format", "txt"]]) {
                    fs.writeFileSync(path.join(project, accepted), originalB);
                    const previousCandidates = candidateFiles(tmp);
                    const { error, status, stdout, stderr } = spawnSync(
                        process.execPath,
                        [
                            cli, mode, "--validatesyntax", "--no-parse", "--nolintafter", "--failon", "none", "--no-insight",
                            "--rulesets", "IfStatementBraces,UnnecessarySemicolon", "--ignorepattern", "excluded/**",
                            "--output", output, ...transport, accepted, excluded, rejected,
                        ],
                        {
                            cwd: project,
                            env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp, NO_COLOR: "1" },
                            encoding: "utf8",
                            timeout: 120000,
                        },
                    );
                    assert.ifError(error);
                    const streams = `${mode}: exit ${status}\nstdout: ${stdout}\nstderr: ${stderr}`;
                    assert.deepEqual(fs.readFileSync(path.join(project, accepted)), Buffer.from(fixedB), streams);
                    assert.deepEqual(fs.readFileSync(path.join(project, excluded)), Buffer.from(originalC));
                    assert.deepEqual(fs.readFileSync(configPath), Buffer.from(config));
                    assert.deepEqual(fs.readFileSync(path.join(project, rejected)), Buffer.from(originalA), streams);
                    assert.equal(status, 1, `Expected syntax rejection. ${streams}`);
                    assert.equal(stderr, "");

                    const retained = candidateFiles(tmp);
                    assert(previousCandidates.every((file) => retained.includes(file)), "Earlier candidates must remain available");
                    const newCandidates = retained.filter((file) => !previousCandidates.includes(file));
                    assert.equal(newCandidates.length, 1, "Only the rejected file must have a new retained candidate");
                    const [candidate] = newCandidates;
                    assertCandidate(candidate, tmp);
                    if (output === "json") {
                        assertJson(stdout, project, candidate);
                    } else {
                        assert(stdout.includes(path.join(project, rejected)), stdout);
                        assert.match(stdout, /Invalid Groovy syntax in the candidate source \(line \d+, column \d+\)/);
                        assert(stdout.includes("NglFixValidationError"), stdout);
                        assert(stdout.includes(candidate), stdout);
                        assert(stdout.includes("npm-groovy-lint results in 2 linted files:"), stdout);
                        assert(!stdout.includes("Excluded.groovy"), stdout);
                    }
                }
            } finally {
                try {
                    await server?.stop();
                } finally {
                    fs.rmSync(root, { recursive: true, force: true });
                }
            }
        });
    }
});
