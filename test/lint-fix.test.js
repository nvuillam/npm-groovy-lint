#! /usr/bin/env node
import NpmGroovyLint from "../lib/groovy-lint.js";
import assert from "assert";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "os";
import * as path from "path";
import { beforeEachTestCase, copyFilesInTmpDir, checkCodeNarcCallsCounter, SAMPLE_FILE_BIG_PATH, SAMPLE_FILE_SMALL_PATH } from "./helpers/common.js";

describe("Lint with stdin", function () {
    function run(input, ...flags) {
        const result = spawnSync(process.execPath, ["lib/index.js", "--noserver", "--output", "stdout", "--failon", "none", ...flags, "-"], {
            input,
            encoding: "utf8",
        });
        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stderr, "");
        return result.stdout;
    }

    it("preserves plain stdin stdout with or without syntax validation", function () {
        const input = "def x = 1\n";
        assert.strictEqual(run(input, "--validatesyntax"), run(input));
    });

    it("can lint again when formatting exposes a leading quote", function () {
        const input = '    "hello";\n';
        const formatted = "'hello'" + os.EOL;
        assert.strictEqual(run(input, "--format"), formatted + "\n");
        assert.strictEqual(run(input, "--format", "--validatesyntax"), formatted);
    });
});

describe("Lint & fix with API", function () {
    beforeEach(beforeEachTestCase);

    // The `recommended` preset excludes the Space* rules because they cost about 45% of a
    // lint run. --fix borrows the `format` preset's rules so it still repairs layout.
    it("(API:source) --fix repairs spacing even though recommended excludes the Space* rules", async function () {
        const lintOnly = await new NpmGroovyLint(
            { source: "def foo(){\n    return 1\n}\n", nolintafter: true, output: "none", failon: "none", insight: false },
            {},
        ).run();
        const reportedByLint = (lintOnly.lintResult.files[0]?.errors || []).map((error) => error.rule);
        assert(!reportedByLint.includes("SpaceBeforeOpeningBrace"), `plain linting must not report SpaceBeforeOpeningBrace, got ${reportedByLint}`);

        const fixed = await new NpmGroovyLint(
            { source: "def foo(){\n    return 1\n}\n", fix: true, nolintafter: true, output: "none", failon: "none", insight: false },
            {},
        ).run();
        const fixedSource = fixed.lintResult.files[0].updatedSource;
        assert(fixedSource.includes("def foo() {"), `--fix should still add the space, got: ${JSON.stringify(fixedSource)}`);
    });

    it("(API:file) --fix does not re-enable a Space* rule disabled in .groovylintrc", async function () {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ngl-fix-off-"));
        try {
            fs.writeFileSync(
                path.join(tmpDir, ".groovylintrc.json"),
                JSON.stringify({ extends: "recommended", rules: { "formatting.SpaceBeforeOpeningBrace": "off" } }),
            );
            fs.writeFileSync(path.join(tmpDir, "Sample.groovy"), "def foo(){\n    return 1\n}\n");
            await new NpmGroovyLint(
                [
                    process.execPath,
                    "",
                    "--path",
                    tmpDir,
                    "--files",
                    "**/Sample.groovy",
                    "--fix",
                    "--no-insight",
                    "--failon",
                    "none",
                    "--output",
                    "none",
                ],
                {},
            ).run();
            const fixedSource = fs.readFileSync(path.join(tmpDir, "Sample.groovy"), "utf8");
            assert(fixedSource.includes("def foo(){"), `a disabled rule must stay disabled under --fix, got: ${JSON.stringify(fixedSource)}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("(API:source) should lint then fix only a list of errors", async function () {
        const sampleFilePath = SAMPLE_FILE_BIG_PATH;
        const prevFileContent = fs.readFileSync(sampleFilePath).toString();
        const npmGroovyLintConfig = {
            source: prevFileContent,
            sourcefilepath: sampleFilePath,
            nolintafter: true,
            output: "none",
            insight: false,
            // Fixing a list of already-reported errors can only repair what the lint pass reported:
            // `recommended` reports likely mistakes only, so the layout errors this exercises come
            // from `advanced`. A plain `--fix` run gets them through the `format` preset instead.
            config: "advanced",
            verbose: true,
        };
        const linter = await new NpmGroovyLint(npmGroovyLintConfig, {}).run();

        let errIdList = linter.lintResult.files[0].errors.filter((error) => error.fixable === true).map((err) => err.id);
        errIdList = errIdList.slice(0, 500);
        await linter.fixErrors(errIdList);

        assert(linter.status === 1, `Linter status is 1 (${linter.status} returned)`);
        assert(linter.lintResult.summary.totalFixedNumber >= 100, "Errors have been fixed"); // can be more than the five sent errors, as there are other triggered fixes
        assert(linter.lintResult.files[0].updatedSource && linter.lintResult.files[0].updatedSource !== prevFileContent, "Source has been updated");
        assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");
        checkCodeNarcCallsCounter(2);
    });

    it("(API:source) should lint and fix (one shot)", async function () {
        const sampleFilePath = SAMPLE_FILE_BIG_PATH;
        const expectedFixedErrs = 1076;
        const prevFileContent = fs.readFileSync(sampleFilePath).toString();
        const npmGroovyLintConfig = {
            source: prevFileContent,
            sourcefilepath: sampleFilePath,
            fix: true,
            output: "txt",
            insight: false,
            verbose: true,
        };
        const linter = await new NpmGroovyLint(npmGroovyLintConfig, {}).run();

        assert(linter.status === 1, `Linter status is 1 (${linter.status} returned)`);
        assert(
            linter.lintResult.summary.totalFixedNumber >= expectedFixedErrs,
            `${expectedFixedErrs} errors have been fixed (${linter.lintResult.summary.totalFixedNumber} returned)`,
        );
        assert(linter.lintResult.files[0].updatedSource && linter.lintResult.files[0].updatedSource !== prevFileContent, "Source has been updated");
        assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");
        checkCodeNarcCallsCounter(3);
    }).timeout(200000);

    it("(API:source) should lint and fix (no lintagainafterfix)", async function () {
        const sampleFilePath = SAMPLE_FILE_BIG_PATH;
        const expectedFixedErrs = 1076;
        const prevFileContent = fs.readFileSync(sampleFilePath).toString();
        const npmGroovyLintConfig = {
            source: prevFileContent,
            sourcefilepath: sampleFilePath,
            fix: true,
            nolintafter: true,
            output: "txt",
            insight: false,
            verbose: true,
        };
        const linter = await new NpmGroovyLint(npmGroovyLintConfig, {}).run();

        assert(linter.status === 1, `Linter status is 1 (${linter.status} returned)`);
        assert(
            linter.lintResult.summary.totalFixedNumber >= expectedFixedErrs,
            `${expectedFixedErrs} errors have been fixed (${linter.lintResult.summary.totalFixedNumber} returned)`,
        );
        assert(linter.lintResult.files[0].updatedSource && linter.lintResult.files[0].updatedSource !== prevFileContent, "Source has been updated");
        assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");
        checkCodeNarcCallsCounter(2);
    }).timeout(200000);

    it("(API:source) should lint and fix (no lintagainafterfix) 2", async function () {
        const sampleFilePath = SAMPLE_FILE_SMALL_PATH;
        const expectedFixedErrs = 3;
        const prevFileContent = fs.readFileSync(sampleFilePath).toString();
        const npmGroovyLintConfig = {
            source: prevFileContent,
            sourcefilepath: sampleFilePath,
            fix: true,
            nolintafter: true,
            output: "txt",
            insight: false,
            verbose: true,
        };
        const linter = await new NpmGroovyLint(npmGroovyLintConfig, {}).run();

        assert(linter.status === 1, `Linter status is 1 (${linter.status} returned)`);
        assert(
            linter.lintResult.summary.totalFixedNumber >= expectedFixedErrs,
            `${expectedFixedErrs} errors have been fixed (${linter.lintResult.summary.totalFixedNumber} returned)`,
        );
        assert(linter.lintResult.files[0].updatedSource && linter.lintResult.files[0].updatedSource !== prevFileContent, "Source has been updated");
        assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");
        checkCodeNarcCallsCounter(1);
    }).timeout(200000);

    it("(API:file) should lint and fix a Jenkinsfile in one shot", async function () {
        const tmpDir = await copyFilesInTmpDir();
        try {
            const prevFileContent = fs.readFileSync(tmpDir + "/Jenkinsfile").toString();
            const linter = await new NpmGroovyLint(
                [
                    process.execPath,
                    "",
                    "--output",
                    '"npm-groovy-fix-log.json"',
                    "--path",
                    '"' + tmpDir + '"',
                    "--files",
                    "**/Jenkinsfile",
                    "--nolintafter",
                    "--fix",
                    "--no-insight",
                    "--verbose",
                ],
                {},
            ).run();

            assert(linter.status === 1, `Linter status is 1 (${linter.status} returned)`);
            assert(linter.lintResult.summary.totalFixedNumber > 0, "Error have been fixed");
            assert(
                linter.lintResult.files[Object.keys(linter.lintResult.files)[0]].updatedSource !== prevFileContent,
                "File content has been updated",
            );
            assert(fs.existsSync("npm-groovy-fix-log.json"), "Output json file has been produced");
            assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");
            checkCodeNarcCallsCounter(2);
        } finally {
            fs.rmSync("npm-groovy-fix-log.json", { recursive: true, force: true });
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }).timeout(120000);

    it("(API:file) should fix only some errors", async function () {
        const fixRules = [
            // Line rules or not changing line rules

            "Indentation", // ok
            // "UnnecessaryGString",
            // "SpaceBeforeOpeningBrace",
            // "SpaceAfterOpeningBrace",
            // "SpaceAfterCatch",
            // "SpaceAroundOperator",
            // "SpaceAfterComma",
            // "UnnecessaryDefInFieldDeclaration",
            "UnnecessarySemicolon",
            // "IfStatementBraces",
            // "ElseStatementBraces",
            // "ConsecutiveBlankLines",
            // "IndentationClosingBraces",
            // "IndentationComments",
            // "FileEndsWithoutNewline" // ok
        ];
        const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ngl-fixrules-")));
        const logFile = path.join(tmpDir, "npm-groovy-fix-log-should-fix-only-some-errors.txt");
        try {
            fs.cpSync("lib/example", tmpDir, { recursive: true });
            const linter = await new NpmGroovyLint(
                [
                    process.execPath,
                    "",
                    "--path",
                    '"' + tmpDir + '"',
                    "--fix",
                    "--fixrules",
                    fixRules.join(","),
                    "--nolintafter",
                    "--output",
                    logFile,
                    "--failon",
                    "none",
                    "--no-insight",
                    "--verbose",
                ],
                {},
            ).run();

            assert.strictEqual(linter.status, 0);
            assert(!linter.lintResult.summary.detectedRules.NglFixValidationError);
            assert(linter.lintResult.summary.detectedRules.NglParseError > 0);
            assert(linter.lintResult.summary.totalFixedNumber > 0, "Errors have been fixed");
            assert(fs.existsSync(logFile), "Output txt file produced");
            assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");
            checkCodeNarcCallsCounter(1);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }).timeout(120000);

    it("(API:file) should fix all errors except excluded rules", async function () {
        const excludedRules = ["Indentation", "IndentationClosingBraces"];
        const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ngl-fixrules-")));
        const logFile = path.join(tmpDir, "npm-groovy-fix-log-should-exclude-some-rules.txt");
        try {
            fs.cpSync("lib/example", tmpDir, { recursive: true });
            const linter = await new NpmGroovyLint(
                [
                    process.execPath,
                    "",
                    "--path",
                    '"' + tmpDir + '"',
                    "--fix",
                    "--fixrulesexclude",
                    excludedRules.join(","),
                    "--nolintafter",
                    "--output",
                    logFile,
                    "--failon",
                    "none",
                    "--no-insight",
                    "--verbose",
                ],
                {},
            ).run();

            assert.strictEqual(linter.status, 0);
            assert(!linter.lintResult.summary.detectedRules.NglFixValidationError);
            assert(linter.lintResult.summary.totalFixedNumber > 0, "Errors have been fixed");
            assert(fs.existsSync(logFile), "Output txt file produced");
            assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");

            // Verify excluded rules were not applied
            const fixedRules = linter.lintResult.files
                ? Object.values(linter.lintResult.files).flatMap((file) => file.errors?.filter((e) => e.fixed).map((e) => e.rule) || [])
                : [];
            const hasExcludedRule = fixedRules.some((rule) => excludedRules.includes(rule));
            assert(!hasExcludedRule, "Excluded rules should not have been fixed");

            checkCodeNarcCallsCounter(1);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }).timeout(120000);

    it("(API:file) should fix groovy files", async function () {
        const tmpDir = await copyFilesInTmpDir();
        try {
            const linter = await new NpmGroovyLint(
                [
                    process.execPath,
                    "",
                    "--path",
                    '"' + tmpDir + '"',
                    "--output",
                    '"npm-groovy-fix-log-should-fix-groovy-files.txt"',
                    "--fix",
                    "--nolintafter",
                    "--no-insight",
                    "--verbose",
                ],
                {},
            ).run();

            assert(linter.status === 1, `Linter status is 1 (${linter.status} returned)`);
            assert(linter.lintResult.summary.totalFixedNumber > 0, "Errors have been fixed");
            assert(fs.existsSync("npm-groovy-fix-log-should-fix-groovy-files.txt"), "Output txt file produced");
            assert(!linter.outputString.includes("NaN"), "Results does not contain NaN");
            checkCodeNarcCallsCounter(2);
        } finally {
            fs.rmSync("npm-groovy-fix-log-should-fix-groovy-files.txt", { recursive: true, force: true });
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }).timeout(120000);
});
