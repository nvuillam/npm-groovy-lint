// Imports
import { debuglog } from "node:util";
const debug = debuglog("npm-groovy-lint");
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import * as os from "os";
import * as path from "path";
import { performance } from "node:perf_hooks";
import { NpmGroovyLintFix } from "./groovy-lint-fix.js";
import { getNpmGroovyLintRules } from "./groovy-lint-rules.js";
import { collectFixSources, validationDiagnostic } from "./fix-validation.js";

import { CodeNarcCaller } from "./codenarc-caller.js";
import { prepareCodeNarcCall, parseCodeNarcResult } from "./codenarc-factory.js";
import { NPM_GROOVY_LINT_CONSTANTS, loadConfig, getConfigFileName } from "./config.js";
import { optionsDefinition } from "./options.js";
import { computeStats, processOutput } from "./output.js";
import { getNpmGroovyLintVersion, getSourceLines, isErrorInLogLevelScope } from "./utils.js";

class NpmGroovyLint {
    options = {}; // NpmGroovyLint options
    args = []; // Command line arguments

    // Internal
    origin = "initialCall";
    requestKey;
    parseOptions;
    tmpGroovyFileName;

    // Codenarc / CodeNarcServer
    codenarcArgs = [];
    codeNarcBaseDir;
    codeNarcIncludes;
    codeNarcExcludes;
    codeNarcStdOut;
    codeNarcStdErr;
    codeNarcJsonResult;
    fileList;
    inputFileList;
    parseErrors = [];

    // npm-groovy-lint
    serverStatus = "unknown";
    outputType;
    output;
    onlyCodeNarc = false;
    lintResult = {};
    outputString = "";
    status = 0; // 0 if ok, 1 if expected error, 2 if unexpected error, 9 if cancelled request
    error; //
    fixer;
    startElapse;

    // Construction: initialize options & args
    constructor(argsIn, internalOpts = { parseOptions: true }) {
        if (argsIn) {
            this.args = argsIn;
        }
        this.parseOptions = internalOpts.parseOptions !== false;
        this.origin = internalOpts.origin || this.origin;
        this.requestKey = internalOpts.requestKey;
    }

    // Run linting (and fixing if --fix)
    async run() {
        debug(`<<< NpmGroovyLint.run START >>>`);
        const doProcess = await this.preProcess();
        if (doProcess) {
            try {
                await this.callCodeNarc();
                await this.postProcess();
            } finally {
                await this.manageDeleteTmpFiles();
            }
        }
        debug(`>>> NpmGroovyLint.run END <<<`);
        return this;
    }

    // Call an existing NpmGroovyLint instance to request fix of errors
    async fixErrors(errorIds, optns = {}) {
        debug(`Fix errors for ${JSON.stringify(errorIds)} on existing NpmGroovyLint instance`);
        if (!(await this.preProcess())) return;
        try {
            await this.fixValidated(
                {
                    source: optns.source ?? this.options.source,
                    fixrules: optns.fixrules ?? this.options.fixrules,
                    fixrulesexclude: optns.fixrulesexclude ?? this.options.fixrulesexclude,
                    verbose: optns.verbose ?? this.options.verbose,
                    rules: this.options.rules,
                },
                { errorIds, lintAfter: optns.nolintafter !== true },
            );
            this.filterBorrowedFormatRuleErrors();
            this.lintResult = computeStats(this.lintResult);
            this.outputString = await processOutput(
                this.outputType,
                this.output,
                this.lintResult,
                this.options,
                this.fixer,
                optns.source ?? this.options.source,
            );
            this.manageReturnCode();
        } finally {
            await this.manageDeleteTmpFiles();
        }
    }

    // Delete tmp file if needed.
    async manageDeleteTmpFiles() {
        if (!this.tmpGroovyFileName) {
            return;
        }

        await fsPromises.rm(this.tmpGroovyFileName, { force: true });
        debug(`Removed temp file ${this.tmpGroovyFileName} as it is not longer used :)`);
        const tmpDir = path.dirname(this.tmpGroovyFileName);
        if (tmpDir.includes("codeNarcTmpDir_") && (await fsPromises.readdir(tmpDir)).length === 0) {
            await fsPromises.rm(tmpDir, { recursive: true, force: true });
            debug(`Removed temp dir ${tmpDir} as it is not longer used :)`);
        }
        this.tmpGroovyFileName = null;
    }

    // Returns the full path of the configuration file
    async getConfigFilePath(path) {
        return await getConfigFileName(path || this.options.path || this.options.config, this.options.sourcefilepath);
    }

    // Returns the loaded config
    async loadConfig(configFilePath, mode = "lint") {
        return await loadConfig(configFilePath, mode, null, []);
    }

    // Adds the `format` preset rules to a lint ruleset so --fix can repair layout.
    // The `recommended` preset reports likely mistakes only, so it carries no layout rule at
    // all; --format owns them, and --fix borrows them here.
    // Rules already present in the lint config keep their configuration, so a rule the
    // user disabled stays disabled.
    // Only rules the fix engine can actually repair are borrowed: a borrowed rule with no
    // fixer would make --fix report violations it can never fix, and so exit 1 where a
    // plain lint of the same file exits 0. Borrowed rule names are remembered so whatever
    // they could not fix is dropped from the final report (see postProcess): layout is
    // fixed, not reported.
    async addFormattingRulesForFix(configProperties) {
        if (configProperties.codenarcRulesets || (this.options.rulesets && this.options.rulesetsoverridetype !== "appendConfig")) {
            // The caller supplied its own ruleset; do not second-guess it.
            return;
        }
        const formatProperties = await loadConfig(
            this.options.config || this.options.path,
            "format",
            this.options.sourcefilepath || this.options.path,
        );
        const npmGroovyLintRules = await getNpmGroovyLintRules();
        configProperties.rules = configProperties.rules || {};
        this.borrowedFormatRules = [];
        for (const [ruleName, ruleDef] of Object.entries(formatProperties.rules || {})) {
            if (configProperties.rules[ruleName] === undefined && npmGroovyLintRules[ruleName]?.fix) {
                configProperties.rules[ruleName] = ruleDef;
                this.borrowedFormatRules.push(ruleName);
            }
        }
    }

    // Drops the violations that borrowed format rules could not fix: those rules were
    // injected only so --fix can repair layout, and a plain lint with the same
    // configuration would not have reported them at all. Fixed errors are kept, so the
    // output still shows what --fix repaired.
    filterBorrowedFormatRuleErrors() {
        if (!this.borrowedFormatRules?.length || !this.lintResult?.files) {
            return;
        }
        const borrowed = new Set(this.borrowedFormatRules);
        for (const file of Object.keys(this.lintResult.files)) {
            const fileResult = this.lintResult.files[file];
            fileResult.errors = (fileResult.errors || []).filter((err) => err.fixed === true || !borrowed.has(err.rule));
        }
        if (this.status === 1) {
            // The status may have been raised by a borrowed rule's remaining violations
            // (lintAgainAfterFix propagates its own status): reset it and let
            // manageReturnCode() recompute it from the filtered results.
            this.status = 0;
        }
    }

    //////////////////////////////////////////////////////////////////////
    // Below this point, methods should be called only by NpmGroovyLint //
    //////////////////////////////////////////////////////////////////////

    // Actions before call to CodeNarc
    async preProcess() {
        // Reset status so we don't get stale results.
        this.status = 0;
        // Manage when the user wants to use only codenarc args
        if (Array.isArray(this.args) && this.args.includes("--codenarcargs")) {
            this.codenarcArgs = this.args
                .slice(2)
                .filter((userArg) => userArg !== "--codenarcargs") // Strip codenarcargs.
                .map((userArg) => userArg.replace(/^-(\w+)="(.*)"$/, "-$1=$2").replace(/^-(\w+)='(.*)'$/, "-$1=$2")); // Strip quotes around values which CodeNarc doesn't support.
            this.onlyCodeNarc = true;
            return true;
        }

        // Parse options (or force them if coming from lint re-run after fix)
        // Mix between command-line options and .groovyLint file options (priority is given to .groovyLint file)
        if (this.parseOptions) {
            try {
                this.options = optionsDefinition.parse(this.args);
                // Strip quotes around values which CodeNarc doesn't support.
                for (const [key, value] of Object.entries(this.options)) {
                    if (key !== "source" && typeof value === "string") {
                        this.options[key] = value.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
                    }
                }
                const configProperties = await loadConfig(
                    this.options.config || this.options.path,
                    this.options.format ? "format" : "lint",
                    this.options.sourcefilepath || this.options.path,
                );
                // --fix must keep repairing layout even though the `recommended` preset carries
                // no layout rule, so the formatting rules are merged on top of the lint ruleset.
                // Only rules the lint config does not mention are added, so a rule the user set
                // to "off" stays off.
                if (this.options.fix && !this.options.format) {
                    await this.addFormattingRulesForFix(configProperties);
                }
                for (const configProp of Object.keys(configProperties)) {
                    if (this.options[configProp] == null) {
                        this.options[configProp] = configProperties[configProp];
                    }
                }
                // Try to catch input from stdin. if found, use it as groovy source
                if (this.options._ && this.options._[0] === "-") {
                    const stdInData = fs.readFileSync(0, "utf-8");
                    this.options.source = stdInData;
                    this.options._ = [];
                    this.options.sourcefilepath = this.options.sourcefilepath || process.cwd();
                    if (this.options.format || this.options.fix) {
                        this.options.output = "stdout";
                    }
                }
            } catch (err) {
                this.status = 2;
                this.error = {
                    msg: `Parse options error: ${err.message}`,
                    stack: err.stack,
                };
                console.error(this.error.msg);
                return false;
            }
            // Check options consistency: failon & loglevel
            if (this.options.failon && this.options.loglevel) {
                if (!isErrorInLogLevelScope(this.options.failon, this.options.loglevel)) {
                    this.status = 2;
                    this.error = {
                        msg: `failon option (${this.options.failon}) must be > loglevel option (${this.options.loglevel})`,
                    };
                    console.error(this.error.msg);
                    return false;
                }
            }
        } else {
            this.options = this.args;
        }

        // Manage anonymous stats
        if (["initialCall", "index"].includes(this.origin) && this.options.insight === true) {
            this.startElapse = performance.now();
        }

        // Kill running CodeNarcServer
        if (this.options.killserver) {
            const startPerf = performance.now();
            const codeNarcCaller = new CodeNarcCaller(this.codenarcArgs, this.serverStatus, this.args, this.options, {
                groovyFileName: this.tmpGroovyFileName,
            });
            this.outputString = await codeNarcCaller.killCodeNarcServer();
            console.info(this.outputString);
            this.manageStats(startPerf);
            return false;
        }

        // Show version
        if (this.options.version) {
            const v = getNpmGroovyLintVersion();

            const codeNarcVersionLinter = await new NpmGroovyLint([process.execPath, "", "--codenarcargs", "-version"], {}).run();
            const codeNarcVersionLines = [(await getSourceLines(codeNarcVersionLinter.codeNarcStdOut || "Error collecting CodeNarc version"))[0]];

            const versions = [];
            versions.push(`npm-groovy-lint version ${v}`);
            versions.push("");
            versions.push("Embeds:");
            versions.push(...codeNarcVersionLines);
            versions.push(`- Groovy version ${NPM_GROOVY_LINT_CONSTANTS["GroovyVersion"]} (superlite)`);
            const versionsOut = versions.join(os.EOL);
            console.info(versionsOut);
            this.outputString = versionsOut;
            return false;
        }

        // Show help ( index or for an options)
        if (this.options.help) {
            if (this.options._.length) {
                this.outputString = optionsDefinition.generateHelpForOption(this.options._[0]);
            } else {
                this.outputString = optionsDefinition.generateHelp();
            }
            console.info(this.outputString);
            return false;
        }

        // Prepare CodeNarc call then set result on NpmGroovyLint instance
        const codeNarcFactoryResult = await prepareCodeNarcCall(this.options);
        this.setMethodResult(codeNarcFactoryResult);

        return this.error == null ? true : false;
    }

    /* Order of attempts (supposed to work on every config):
        - Call CodeNarcServer via Http (except if --noserver)
        - Launch CodeNarcServer using com.nvuillam.CodeNarcServer, then call CodeNarcServer via Http (except if --noserver)
        - Call CodeNarc java using com.nvuillam.CodeNarcServer (without launching server)
        - Call CodeNarc java using org.codenarc.CodeNarc
    */
    async callCodeNarc() {
        const startPerf = performance.now();
        let serverCallResult = { status: null };
        this.codeNarcCaller = new CodeNarcCaller(this.codenarcArgs, this.serverStatus, this.args, this.options, {
            groovyFileName: this.tmpGroovyFileName ? this.tmpGroovyFileName : null,
            requestKey: this.requestKey || null,
            codeNarcBaseDir: this.codeNarcBaseDir,
            codeNarcIncludes: this.codeNarcIncludes,
            codeNarcExcludes: this.codeNarcExcludes,
            onlyCodeNarc: this.onlyCodeNarc,
            inputFileList: this.inputFileList,
        });
        if (!this.options.noserver) {
            serverCallResult = await this.codeNarcCaller.callCodeNarcServer();
        }
        if ([1, 2, null].includes(serverCallResult.status)) {
            serverCallResult = await this.codeNarcCaller.callCodeNarcJava();
        }
        this.setMethodResult(serverCallResult);
        this.manageStats(startPerf);
    }

    // After CodeNarc call
    async postProcess() {
        // Cancelled request
        if (this.status === 9) {
            console.info(`GroovyLint: Request cancelled by duplicate call on requestKey ${this.requestKey}`);
        }
        // CodeNarc error
        else if ((this.codeNarcStdErr && [null, "", undefined].includes(this.codeNarcStdOut)) || this.status > 0) {
            this.status = 2;
            console.error("GroovyLint: Error running CodeNarc: \n" + this.codeNarcStdErr);
        }
        // only --codenarcargs arguments
        else if (this.onlyCodeNarc) {
            console.log("GroovyLint: Successfully processed CodeNarc: \n" + this.codeNarcStdOut);
        }
        // process npm-groovy-lint options ( output, fix, formatting ...)
        else {
            // Parse XML result as js object
            this.lintResult = await parseCodeNarcResult(
                this.options,
                this.codeNarcBaseDir,
                this.codeNarcJsonResult,
                this.tmpGroovyFileName,
                this.parseErrors,
            );
            // A CodeNarc result npm-groovy-lint cannot read carries a status and an error message
            // but no files or summary: there is nothing to fix, count or format, and going on
            // would fail on the missing fields rather than report the error.
            if (this.lintResult.status === 2) {
                this.status = this.lintResult.status;
                return;
            }
            // Fix all found errors if requested
            if ((this.options.fix || this.options.format) && !["html", "xml"].includes(this.outputType)) {
                await this.fixValidated(
                    {
                        format: this.options.format === true,
                        fixrules: this.options.fixrules,
                        fixrulesexclude: this.options.fixrulesexclude,
                        source: this.options.source,
                        rules: this.options.rules,
                        verbose: this.options.verbose,
                    },
                    { fullRun: true, lintAfter: this.options.nolintafter !== true },
                );
                // Layout is fixed, not reported: drop what the borrowed format rules could not fix
                this.filterBorrowedFormatRuleErrors();
            }
            this.lintResult = computeStats(this.lintResult);
            this.outputString = await processOutput(this.outputType, this.output, this.lintResult, this.options, this.fixer);
        }

        // Manage return code in case failonerror, failonwarning or failoninfo is called
        this.manageReturnCode();
    }

    async fixValidated(options, { errorIds, lintAfter, fullRun }) {
        const original = this.lintResult;
        const ids = errorIds == null ? null : new Set(errorIds);
        const selected = ids && new Set(Object.keys(original.files).filter((file) => original.files[file].errors.some((err) => ids.has(err.id))));
        const sources = await collectFixSources(this, options.source, selected);
        const verdicts = await this.codeNarcCaller.verifySyntax(sources.filter(({ text }) => text !== undefined));
        const sourceTexts = new Map();
        const rejected = new Map();
        let nextId = 0;
        for (const { errors } of Object.values(original.files)) {
            for (const err of errors) nextId = Math.max(nextId, err.id + 1);
        }
        const priorErrors = (file) => (original.files[file]?.errors ?? []).filter(({ fixValidation }) => !fixValidation);
        const reject = (file, stage, verdict) => {
            rejected.set(file, { errors: [...priorErrors(file), validationDiagnostic(nextId++, stage, verdict)] });
        };

        // Stage fixes on the same bytes whose syntax was checked, without writing originals.
        const summary = selected ? original.summary : { ...original.summary, totalFilesLinted: sources.length };
        this.lintResult = { ...original, summary, files: {} };
        for (const { id: file, text } of sources) {
            const verdict = verdicts.get(file);
            if (verdict?.status !== "valid") {
                reject(file, "original", verdict);
                continue;
            }
            sourceTexts.set(file, text);
            if (original.files[file]) this.lintResult.files[file] = { ...original.files[file], errors: priorErrors(file) };
        }
        // A removed or retargeted symlink can leave a selected diagnostic without a source.
        for (const file of selected ?? []) {
            if (!sourceTexts.has(file) && !rejected.has(file)) reject(file, "original");
        }
        this.fixer = new NpmGroovyLintFix(this.lintResult, { ...options, sources: sourceTexts, origin: this.origin });
        await this.fixer.run({ errorIds });
        this.lintResult = this.fixer.updatedLintResult;
        if (fullRun) await this.fixAgainAfterFix(options, (file) => reject(file, "candidate"));

        const candidates = sources.flatMap(({ id, name, disk, text }) => {
            const candidate = this.lintResult.files[id]?.updatedSource;
            return !rejected.has(id) && candidate !== undefined && candidate !== text ? [{ id, name, disk, text: candidate }] : [];
        });
        const finalVerdicts = this.status === 9 ? new Map() : await this.codeNarcCaller.verifySyntax(candidates, { retainRejected: true });
        let firstWriteError;
        for (const { id: file, disk, text } of candidates) {
            const verdict = finalVerdicts.get(file);
            const current = verdict?.status === "valid" && disk && (await fsPromises.readFile(file).catch(() => undefined));
            const fresh = verdict?.status === "valid" && (!disk || current?.equals(disk));
            if (!fresh) {
                reject(file, "candidate", verdict);
            } else if (disk) {
                try {
                    await fsPromises.writeFile(file, text);
                } catch (error) {
                    rejected.set(file, original.files[file]);
                    firstWriteError ??= error;
                }
            }
        }
        for (const [file, entry] of rejected) {
            this.fixer.fixedErrorsByFile.delete(file);
            delete this.fixer.fixableErrors[file];
            this.lintResult.files[file] = entry;
        }
        if (selected) {
            this.lintResult.files = { ...original.files, ...this.lintResult.files };
        }
        if (firstWriteError) throw firstWriteError;

        const refreshUnchanged = !fullRun && rejected.size === 0;
        if (lintAfter && this.status < 2 && (refreshUnchanged || candidates.some(({ id }) => !rejected.has(id)))) {
            const bufferCandidate = candidates.find(({ id }) => id === "0" && !rejected.has(id));
            await this.lintAgainAfterFix(bufferCandidate?.text ?? (typeof this.options.source === "string" ? options.source : undefined), nextId);
        }
    }

    // Lint again after fixes and merge in existing results
    async lintAgainAfterFix(source, nextId) {
        const lintAgainOptions = { ...structuredClone(this.options), source, fix: false, format: false, output: "none" };
        const newLinter = new NpmGroovyLint(lintAgainOptions, {
            parseOptions: false,
            origin: "lintAgainAfterFix",
        });
        await newLinter.run();
        if (newLinter.status < 2) {
            this.lintResult = this.mergeResults(this.lintResult, newLinter.lintResult, nextId);
        }
        this.status = newLinter.status;
    }

    async fixAgainAfterFix(options, unavailable) {
        const sources = new Map();
        const triggered = new Set();
        for (const [file, { errors, updatedSource }] of Object.entries(this.lintResult.files)) {
            for (const err of errors) {
                if (!err.fixed || !err.triggersAgainAfterFix?.length) continue;
                sources.set(file, updatedSource);
                for (const rule of err.triggersAgainAfterFix) triggered.add(rule);
            }
        }
        const fixRules = [...triggered].filter((rule) => !this.fixer.fixRulesExcluded?.includes(rule));
        if (!fixRules.length) return;
        const npmGroovyLintRules = this.fixer.npmGroovyLintRules;
        const lintRules = this.options.rules || {};
        const effectiveRules = this.options.rulesets?.startsWith("{") ? JSON.parse(this.options.rulesets) : {};
        // A triggered rule keeps the configuration the lint ruleset gives it, and is run bare when
        // the lint ruleset does not mention it: `recommended` carries no layout rule, yet fixing
        // braces still has to re-run Indentation. A rule the user disabled stays disabled, and the
        // npm-groovy-lint-only rules (IndentationClosingBraces...) stay out of the CodeNarc
        // ruleset, which would reject them - they are fixed through fixrules below.
        const rules = Object.fromEntries(
            fixRules
                .filter((rule) => npmGroovyLintRules[rule]?.isCodeNarcRule !== false && !isRuleDisabled(lintRules[rule]))
                .map((rule) => [rule, effectiveRules[rule] ?? lintRules[rule] ?? {}]),
        );
        if (Object.keys(rules).length === 0) return;

        const secondOptions = {
            ...structuredClone(this.options),
            fix: false,
            format: false,
            parse: false,
            output: "none",
            failon: "none",
            rulesets: undefined,
            rules,
            _: [],
            ignorepattern: undefined,
        };
        let stageDir;
        const logicalFiles = new Map();
        try {
            if (typeof this.options.source === "string") {
                secondOptions.source = sources.get("0");
                logicalFiles.set("0", "0");
            } else {
                stageDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "ngl-fix-stage-")).catch(() => undefined);
                secondOptions.path = stageDir;
                for (const [file, candidate] of sources) {
                    const relative = path.relative(this.codeNarcBaseDir, file);
                    if (!stageDir || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
                        unavailable(file);
                        continue;
                    }
                    const stagedFile = path.join(stageDir, relative);
                    try {
                        await fsPromises.mkdir(path.dirname(stagedFile), { recursive: true });
                        await fsPromises.writeFile(stagedFile, candidate);
                        logicalFiles.set(stagedFile, file);
                    } catch {
                        unavailable(file);
                    }
                }
                secondOptions._ = [...logicalFiles.keys()];
            }
            if (!logicalFiles.size) return;
            const second = await new NpmGroovyLint(secondOptions, { parseOptions: false, origin: "fixAgainAfterFix" }).run();
            if (second.status > 1) {
                this.status = second.status;
                for (const file of logicalFiles.values()) unavailable(file);
                return;
            }
            const files = Object.fromEntries(
                Object.entries(second.lintResult.files)
                    .filter(([file]) => logicalFiles.has(file))
                    .map(([file, result]) => [logicalFiles.get(file), result]),
            );
            const fixer = await new NpmGroovyLintFix(
                { files },
                {
                    fixrules: fixRules.join(","),
                    fixrulesexclude: options.fixrulesexclude,
                    rules,
                    sources,
                },
            ).run();
            for (const [file, result] of Object.entries(fixer.updatedLintResult.files)) {
                this.lintResult.files[file].updatedSource = result.updatedSource;
            }
        } finally {
            if (stageDir) await fsPromises.rm(stageDir, { recursive: true, force: true });
        }
    }

    // Merge results after control lint after fixing
    mergeResults(lintResAfterFix, lintResControl, nextId) {
        const mergedLintResults = { ...lintResAfterFix, files: { ...lintResAfterFix.files } };
        for (const [file, result] of Object.entries(lintResAfterFix.files)) {
            if (result.errors.some((err) => err.fixValidation)) continue;
            const fixed = result.errors.filter((err) => err.fixed === true);
            const remaining = lintResControl.files?.[file]?.errors ?? [];
            // Control lint restarts at zero. Keep fixed and rejected IDs reserved for targeted retries.
            const active = remaining.map((err) => ({ ...err, id: nextId++ }));
            mergedLintResults.files[file] = { ...result, errors: active.concat(fixed) };
        }
        return mergedLintResults;
    }

    // Set lib results on this NpmGroovyLint instance
    setMethodResult(libResult) {
        for (const propName of Object.keys(libResult)) {
            this[propName] = libResult[propName];
        }
    }

    // Increment stats for test classes in necessary
    manageStats(startPerf) {
        if (globalThis && globalThis.codeNarcCallsCounter >= 0) {
            globalThis.codeNarcCallsCounter++;
            const optionsLog = JSON.parse(JSON.stringify(this.options));
            for (const prop of ["source", "rules", "verbose", "loglevel", "serverhost", "serverport", "_"]) {
                delete optionsLog[prop];
            }
            globalThis.codeNarcCalls.push({
                origin: this.origin,
                elapse: parseInt(performance.now() - startPerf),
                options: optionsLog,
                args: this.codenarcArgs,
            });
        }
    }

    // Exit with code 1 if failon, failonerror, failonwarning or failoninfo is set
    manageReturnCode() {
        if (this.status > 1) {
            // There has been a fatal error before, so there are no results
            return;
        }
        if (Object.values(this.lintResult.files ?? {}).some(({ errors }) => errors.some((err) => err.fixValidation))) {
            this.status = 1;
        }
        const failureLevel =
            this.options.failon && this.options.failon !== "none"
                ? this.options.failon
                : this.options.failonerror
                  ? "error"
                  : this.options.failonwarning
                    ? "warning"
                    : this.options.failoninfo
                      ? "info"
                      : "none";
        if (failureLevel === "none") {
            return;
        }
        if (this.lintResult.summary == null) {
            // Special case like --codenarcargs (should not be used in thee future)
            return;
        }

        const errorNb = this.lintResult.summary.totalRemainingErrorNumber;
        const warningNb = this.lintResult.summary.totalRemainingWarningNumber;
        const infoNb = this.lintResult.summary.totalRemainingInfoNumber;

        // Fail on error
        if (failureLevel === "error" && errorNb > 0) {
            if (!["json", "sarif", "stdout"].includes(this.outputType)) {
                console.error(`Failure: ${this.lintResult.summary.totalRemainingErrorNumber} error(s) have been found`);
            }
            this.status = 1;
        }
        // Fail on warning
        else if (failureLevel === "warning" && (errorNb > 0 || warningNb > 0)) {
            if (!["json", "sarif", "stdout"].includes(this.outputType)) {
                console.error(
                    `Failure: ${this.lintResult.summary.totalRemainingErrorNumber} error(s) have been found \n ${this.lintResult.summary.totalRemainingWarningNumber} warning(s) have been found`,
                );
            }
            this.status = 1;
        }
        // Fail on info
        else if (failureLevel === "info" && (errorNb > 0 || warningNb > 0 || infoNb > 0)) {
            if (!["json", "sarif", "stdout"].includes(this.outputType)) {
                console.error(
                    `Failure: ${this.lintResult.summary.totalRemainingErrorNumber} error(s) have been found \n ${this.lintResult.summary.totalRemainingWarningNumber} warning(s) have been found \n ${this.lintResult.summary.totalRemainingInfoNumber} info(s) have been found`,
                );
            }
            this.status = 1;
        }
    }
}

// A rule definition from a .groovylintrc config that switches the rule off, in any of the
// accepted notations
function isRuleDisabled(ruleDefinition) {
    return (
        ruleDefinition === "off" ||
        (ruleDefinition != null &&
            typeof ruleDefinition === "object" &&
            (ruleDefinition.severity === "off" || ruleDefinition.enabled === false || ruleDefinition.disabled === true))
    );
}

export default NpmGroovyLint;
