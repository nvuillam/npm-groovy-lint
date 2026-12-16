// Imports
import { debuglog } from "node:util";
const debug = debuglog("npm-groovy-lint");
const trace = debuglog("npm-groovy-lint-trace");
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import * as os from "os";
import * as path from "path";
import { performance } from "node:perf_hooks";
import { NpmGroovyLintFix } from "./groovy-lint-fix.js";
import { getNpmGroovyLintRules } from "./groovy-lint-rules.js";
import { collectFixSources, DeferredFixSources, isFreshFixSource, validationDiagnostic } from "./fix-validation.js";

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
    #acceptedInlineSource;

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
        this.fixSources = internalOpts.fixSources;
    }

    // Run linting (and fixing if --fix)
    async run() {
        debug(`<<< NpmGroovyLint.run START >>>`);
        this.#acceptedInlineSource = undefined;
        try {
            if ((await this.preProcess()) && (await this.callCodeNarc()) !== false) await this.postProcess();
        } finally {
            await this.cleanup();
        }
        debug(`>>> NpmGroovyLint.run END <<<`);
        return this;
    }

    // Call an existing NpmGroovyLint instance to request fix of errors
    async fixErrors(errorIds, optns = {}) {
        debug(`Fix errors for ${JSON.stringify(errorIds)} on existing NpmGroovyLint instance`);
        try {
            if (!(await this.preProcess())) return;
            const validatesyntax = optns.validatesyntax ?? this.options.validatesyntax;
            const source = optns.source ?? (validatesyntax === true ? this.#acceptedInlineSource : undefined) ?? this.options.source;
            if (validatesyntax === true) await this.beginDeferredFixes(source, errorIds);
            await this.runFixer(
                {
                    verbose: optns.verbose ?? this.options.verbose,
                    fixrules: optns.fixrules ?? this.options.fixrules,
                    fixrulesexclude: optns.fixrulesexclude ?? this.options.fixrulesexclude,
                    source,
                    ...(this.fixSources && { rules: this.options.rules }),
                },
                errorIds,
            );
            // The public API keeps its existing conditional refresh, without scheduling a triggered fix pass.
            if (optns.nolintafter !== true) {
                await this.lintAgainAfterFix({ refreshOnly: this.ownsFixSources });
            }
            if (this.fixSources) await this.publishDeferredFixes();
            this.filterBorrowedFormatRuleErrors();
            this.lintResult = computeStats(this.lintResult);
            this.outputString = await processOutput(
                this.outputType,
                this.output,
                this.lintResult,
                { ...this.options, validatesyntax },
                this.fixer,
                source,
            );
            this.manageReturnCode();
        } finally {
            await this.cleanup();
        }
    }

    async cleanup() {
        try {
            if (this.ownsFixSources) {
                await this.fixSources.close();
                this.fixSources = undefined;
                this.ownsFixSources = false;
            }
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
                    if (typeof value === "string") {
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
        // A refresh must also omit unavailable inputs when no candidate changed.
        const working =
            !this.tmpGroovyFileName && (this.fixSources?.candidates.size || this.fixSources?.unavailable.size)
                ? await this.fixSources.stage()
                : undefined;
        if (working && working.paths.length === 0) return false;
        this.workingFiles = working;
        const args = working
            ? this.codenarcArgs
                  .filter((arg) => !arg.startsWith("-excludes="))
                  .map((arg) => (arg.startsWith("-basedir=") ? `-basedir=${working.baseDir}` : arg))
            : this.codenarcArgs;
        const codeNarcCaller = new CodeNarcCaller(args, this.serverStatus, this.args, this.options, {
            groovyFileName: this.tmpGroovyFileName ? this.tmpGroovyFileName : null,
            requestKey: this.requestKey || null,
            codeNarcBaseDir: working?.baseDir ?? this.codeNarcBaseDir,
            codeNarcIncludes: this.codeNarcIncludes,
            // collectFixSources already applied exclusions against the logical paths.
            codeNarcExcludes: working ? [] : this.codeNarcExcludes,
            onlyCodeNarc: this.onlyCodeNarc,
            inputFileList: working?.paths ?? this.inputFileList,
        });
        this.codeNarcCaller = codeNarcCaller;
        if (!this.options.noserver) {
            serverCallResult = await codeNarcCaller.callCodeNarcServer();
        }
        if ([1, 2, null].includes(serverCallResult.status)) {
            serverCallResult = await codeNarcCaller.callCodeNarcJava();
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
                this.workingFiles,
            );
            // A CodeNarc result npm-groovy-lint cannot read carries a status and an error message
            // but no files or summary: there is nothing to fix, count or format, and going on
            // would fail on the missing fields rather than report the error.
            if (this.lintResult.status === 2) {
                this.status = this.lintResult.status;
                return;
            }
            // API callers can enable validation later in fixErrors(). Bind disk identities to this lint, not to that later call.
            const apiDiskLint = !this.tmpGroovyFileName && !["index", "fixAgainAfterFix", "lintAgainAfterFix"].includes(this.origin);
            this.lintedFixSources = apiDiskLint ? await collectFixSources(this) : undefined;
            // Fix all found errors if requested. HTML and XML remain CodeNarc reports.
            if ((this.options.fix || this.options.format) && !["html", "xml"].includes(this.outputType)) {
                if (this.options.validatesyntax === true && !this.fixSources) await this.beginDeferredFixes();
                await this.runFixer({
                    format: this.options.format === true,
                    fixrules: this.options.fixrules,
                    fixrulesexclude: this.options.fixrulesexclude,
                    source: this.options.source,
                    origin: this.origin,
                    rules: this.options.rules,
                    verbose: this.options.verbose,
                });
                // Post actions
                const checkIfFixAgainRequiredRes = this.checkIfFixAgainRequired();
                if (checkIfFixAgainRequiredRes.runAgain === true && this.origin !== "fixAgainAfterFix") {
                    await this.fixAgainAfterFix(checkIfFixAgainRequiredRes.files);
                }
                // If there has been fixes, call CodeNarc again to get updated error list
                if (
                    this.fixer.fixedErrorsNumber > 0 &&
                    this.options.nolintafter !== true &&
                    this.origin !== "fixAgainAfterFix" &&
                    (!this.fixSources || this.status < 2)
                ) {
                    await this.lintAgainAfterFix();
                }
                if (this.ownsFixSources) await this.publishDeferredFixes();
                // Layout is fixed, not reported: drop what the borrowed format rules could not fix
                this.filterBorrowedFormatRuleErrors();
            }
            // Output result
            this.lintResult = computeStats(this.lintResult);
            this.outputString = await processOutput(this.outputType, this.output, this.lintResult, this.options, this.fixer);
        }

        // Manage return code in case failonerror, failonwarning or failoninfo is called
        this.manageReturnCode();
    }

    async beginDeferredFixes(replacement, errorIds) {
        const { sources, excluded } = this.lintedFixSources ?? (await collectFixSources(this));
        const original = { ...this.lintResult, files: Object.fromEntries(Object.entries(this.lintResult.files).filter(([id]) => !excluded.has(id))) };
        const selected =
            errorIds == null
                ? null
                : new Set(
                      Object.keys(original.files).filter((file) =>
                          original.files[file].errors.some((err) => !err.fixed && !err.fixValidation && errorIds.includes(err.id)),
                      ),
                  );
        this.fixSources = new DeferredFixSources(sources, this.codeNarcCaller.execOpts.codeNarcBaseDir, replacement, selected);
        this.ownsFixSources = true;
        this.fixSources.original = original;
        this.fixSources.nextId = 0;
        for (const { errors } of Object.values(original.files)) {
            for (const { id } of errors) this.fixSources.nextId = Math.max(this.fixSources.nextId, id + 1);
        }
        this.lintResult = selected ? original : { ...original, summary: { ...original.summary, totalFilesLinted: sources.length } };
    }

    async runFixer(options, errorIds) {
        let result = this.lintResult;
        if (this.fixSources) {
            const scope = this.fixSources.selected;
            const files = {};
            const sources = new Map();
            const eligible = Object.entries(result.files).filter(([file]) => (!scope || scope.has(file)) && !this.fixSources.unavailable.has(file));
            const texts = await Promise.all(eligible.map(([file]) => this.fixSources.workingText(file)));
            for (const [index, [file, entry]] of eligible.entries()) {
                const text = texts[index];
                if (text === undefined) {
                    if (scope || entry.errors.some(({ fixable, fixed }) => fixable && !fixed)) this.fixSources.unavailable.add(file);
                    continue;
                }
                sources.set(file, text);
                files[file] = { ...entry, errors: entry.errors.filter(({ fixValidation }) => !fixValidation) };
            }
            result = { ...result, files };
            options.sources = sources;
            options.write = (file, text) => this.fixSources.candidates.set(file, text);
        }
        this.fixer = await new NpmGroovyLintFix(result, { ...options, save: !this.tmpGroovyFileName }).run({ errorIds });
        this.lintResult = this.fixer.updatedLintResult;
    }

    async publishDeferredFixes() {
        const { original, inputs, candidates, unavailable, selected } = this.fixSources;
        const files = this.lintResult.files;
        const reject = (file, verdict) => {
            files[file] = {
                errors: [
                    ...(original.files[file]?.errors ?? []).filter(({ fixValidation }) => !fixValidation),
                    validationDiagnostic(this.fixSources.nextId++, "candidate", verdict),
                ],
            };
            this.fixer.fixedErrorsByFile.delete(file);
            delete this.fixer.fixableErrors[file];
        };
        const proposed = [];
        for (const [id, text] of candidates) {
            if (unavailable.has(id)) continue;
            const input = inputs.get(id);
            const bytes = Buffer.from(text);
            if (input.disk ? bytes.equals(input.disk) : text === (this.#acceptedInlineSource ?? input.text)) {
                files[id] = original.files[id] ?? { errors: [] };
                this.fixer.fixedErrorsByFile.delete(id);
            } else {
                proposed.push({ id, name: input.name, text, bytes });
            }
        }
        for (const file of unavailable) {
            if (candidates.has(file) || (original.files[file] && (!selected || selected.has(file)))) reject(file);
        }
        const verdicts =
            this.status > 1 || proposed.length === 0 ? new Map() : await this.codeNarcCaller.verifySyntax(proposed, { retainRejected: true });
        let firstWriteError;
        for (const { id, text, bytes } of proposed) {
            const input = inputs.get(id);
            const verdict = verdicts.get(id);
            if (verdict?.status !== "valid" || (input.disk && !(await isFreshFixSource(input)))) {
                reject(id, verdict);
                continue;
            }
            if (input.disk) {
                try {
                    await fsPromises.writeFile(input.target, bytes);
                } catch (error) {
                    files[id] = original.files[id] ?? { errors: [] };
                    this.fixer.fixedErrorsByFile.delete(id);
                    delete this.fixer.fixableErrors[id];
                    firstWriteError ??= error;
                    continue;
                }
            } else {
                // A later rejection hides updatedSource but must not undo an accepted editor change.
                this.#acceptedInlineSource = text;
            }
            files[id] ??= { errors: [] };
            files[id].updatedSource = text;
        }
        this.lintResult.files = { ...original.files, ...files };
        this.fixer.updatedLintResult = this.lintResult;
        if (firstWriteError) throw firstWriteError;
    }

    // Check if fixed errors required a new lint & fix
    checkIfFixAgainRequired() {
        let runAgain = false;
        const runAgainOnFiles = {};
        for (const file of Object.keys(this.lintResult.files)) {
            for (const err of this.lintResult.files[file].errors) {
                if (err.fixed === true && err.triggersAgainAfterFix && err.triggersAgainAfterFix.length > 0) {
                    runAgain = true;
                    runAgainOnFiles[file] = runAgainOnFiles[file] ? runAgainOnFiles[file] : { fixrules: [] };
                    runAgainOnFiles[file].fixrules.push(...err.triggersAgainAfterFix);
                }
            }
        }
        return { runAgain: runAgain, files: runAgainOnFiles };
    }

    // Lint again after fixes and merge in existing results
    async lintAgainAfterFix({ refreshOnly = false } = {}) {
        // same Options except fix = false & output = none
        const lintAgainOptions = structuredClone(this.options);
        if (typeof this.options.source === "string") {
            lintAgainOptions.source = this.fixSources ? await this.fixSources.workingText("0") : this.lintResult.files[0].updatedSource;
        }
        lintAgainOptions.fix = false;
        if (refreshOnly) lintAgainOptions.format = false;
        lintAgainOptions.output = "none";
        trace(`Fix is done, lint again with options ${JSON.stringify(lintAgainOptions)}`);
        const newLinter = new NpmGroovyLint(lintAgainOptions, {
            parseOptions: false,
            origin: "lintAgainAfterFix",
            fixSources: this.fixSources,
        });
        // Run linter
        await newLinter.run();
        // Merge new linter results in existing results
        if (!this.fixSources || newLinter.status < 2) this.lintResult = this.mergeResults(this.lintResult, newLinter.lintResult);
        this.status = newLinter.status;
    }

    // Fix again after fix because fixed rules contained triggersAgainAfterFix property (for the moment, only Indentation rule)
    async fixAgainAfterFix(filesAndRulesToProcess) {
        const fixAgainOptions = structuredClone(this.options);
        // Gather rules to lint & fix again
        let fixRules = [];
        for (const file of Object.keys(filesAndRulesToProcess)) {
            fixRules.push(...filesAndRulesToProcess[file].fixrules);
        }
        fixRules = [...new Set(fixRules)]; // Remove duplicates
        // If there are excluded rules, filter them out from the fixRules list
        if (this.options.fixrulesexclude) {
            const excludedRules = this.options.fixrulesexclude
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);
            fixRules = fixRules.filter((rule) => !excludedRules.includes(rule));
        }
        // If all rules were excluded, don't run fixAgainAfterFix
        if (fixRules.length === 0) {
            debug(`All triggered rules are excluded, skipping fixAgainAfterFix`);
            return;
        }
        if (typeof this.options.source === "string") {
            fixAgainOptions.source = this.fixSources ? await this.fixSources.workingText("0") : this.lintResult.files[0].updatedSource;
        }
        // Lint & fix again only the requested rules for better performances
        delete fixAgainOptions.format;
        delete fixAgainOptions.rules;
        delete fixAgainOptions.overriddenRules;
        // The child parses these options again. Server defaults are not explicit arguments to --noserver.
        if (fixAgainOptions.noserver) {
            delete fixAgainOptions.serverhost;
            delete fixAgainOptions.serverport;
        }
        // A triggered rule keeps the configuration the lint ruleset gives it, and is run bare when
        // the lint ruleset does not mention it: `recommended` carries no layout rule, yet fixing
        // braces still has to re-run Indentation. A rule the user disabled stays disabled, and the
        // npm-groovy-lint-only rules (IndentationClosingBraces...) stay out of the CodeNarc
        // ruleset, which would reject them - they are fixed through fixrules below.
        const npmGroovyLintRules = await getNpmGroovyLintRules();
        const lintRules = this.options.rules || {};
        fixAgainOptions.rulesets = fixRules
            .filter((ruleName) => npmGroovyLintRules[ruleName]?.isCodeNarcRule !== false)
            .filter((ruleName) => !isRuleDisabled(lintRules[ruleName]))
            .map((ruleName) => (lintRules[ruleName] === undefined ? ruleName : `${ruleName}${JSON.stringify(lintRules[ruleName])}`))
            .join(",");
        if (fixAgainOptions.rulesets === "") {
            debug(`All triggered rules are disabled by the configuration, skipping fixAgainAfterFix`);
            return;
        }
        fixAgainOptions.fix = true;
        fixAgainOptions.fixrules = fixRules.join(",");
        fixAgainOptions.output = "none";
        // Process lint & fix
        debug(`Fix triggered rule requiring another lint & fix, do it again with options ${JSON.stringify(fixAgainOptions)}`);
        const newLinter = new NpmGroovyLint(fixAgainOptions, { origin: "fixAgainAfterFix", fixSources: this.fixSources });
        await newLinter.run();

        // Deferred publication reads every pass's last write directly, not the merged updatedSource.
        if (this.fixSources) {
            if (newLinter.status > 1) this.status = newLinter.status;
        } else {
            this.lintResult = this.mergeFixAgainResults(this.lintResult, newLinter.lintResult);
        }
    }

    // Merge results after control lint after fixing
    mergeResults(lintResAfterFix, lintResControl) {
        if (this.fixSources) {
            const files = { ...lintResAfterFix.files };
            for (const file of Object.keys(this.fixSources.original.files)) {
                if (this.fixSources.unavailable.has(file)) continue;
                if (this.fixSources.selected && !this.fixSources.selected.has(file)) continue;
                const fixed = files[file]?.errors.filter(({ fixed }) => fixed === true) ?? [];
                if (!lintResControl.files) continue;
                const errors = (lintResControl.files[file]?.errors ?? []).map((err) => ({ ...err, id: this.fixSources.nextId++ }));
                files[file] = { errors: errors.concat(fixed) };
            }
            return { ...lintResAfterFix, files };
        }
        const mergedLintResults = { files: {} };
        for (const afterFixResFileNm of Object.keys(lintResAfterFix.files)) {
            // Append fixed errors to errors found via control lint (post fix)
            const afterFixFileErrors = lintResAfterFix.files[afterFixResFileNm].errors;
            const fixedErrors = afterFixFileErrors.filter((err) => err.fixed === true);
            const controlFileErrors =
                lintResControl.files && lintResControl.files[afterFixResFileNm] ? lintResControl.files[afterFixResFileNm].errors || [] : [];
            const mergedFileErrors = controlFileErrors.concat(fixedErrors);
            mergedLintResults.files[afterFixResFileNm] = { errors: mergedFileErrors };
            // Set updatedSource in results in provided
            if (lintResAfterFix.files[afterFixResFileNm].updatedSource) {
                mergedLintResults.files[afterFixResFileNm].updatedSource = lintResAfterFix.files[afterFixResFileNm].updatedSource;
            }
        }
        return mergedLintResults;
    }

    // Merge results after second fix performed (only get updated source)
    mergeFixAgainResults(lintResToUpdate, lintResAfterNewFix) {
        if (lintResToUpdate.files && lintResToUpdate.files[0]) {
            if (Object.keys(lintResAfterNewFix.files).length > 0) {
                const key = Object.keys(lintResAfterNewFix.files)[0];
                const updtSource = lintResAfterNewFix.files[key].updatedSource;
                if (updtSource) {
                    lintResToUpdate.files[0] = Object.assign(lintResToUpdate.files[0], { updatedSource: updtSource });
                }
            }
        } else if (lintResAfterNewFix && lintResAfterNewFix.files) {
            for (const afterNewFixResFileNm of Object.keys(lintResAfterNewFix.files)) {
                // Set updatedSource in results in provided
                if (lintResAfterNewFix.files[afterNewFixResFileNm].updatedSource) {
                    lintResToUpdate.files[afterNewFixResFileNm].updatedSource = lintResAfterNewFix.files[afterNewFixResFileNm].updatedSource;
                }
            }
        }
        return lintResToUpdate;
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
        // Children see provisional diagnostics. Only the owner reports a lint failure from validated output.
        if (this.fixSources && !this.ownsFixSources) return;
        if (this.ownsFixSources && Object.values(this.lintResult.files).some(({ errors }) => errors.some(({ fixValidation }) => fixValidation))) {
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
