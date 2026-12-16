import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// The Ant scan has already applied its exclusions. Explicit paths in fileList can still
// include excluded files: Request.removeExcludedFiles uses CodeNarc's WildcardPattern.
function explicitExclusion(patterns, baseDir) {
    const regexes = (patterns ?? []).map(
        (pattern) =>
            new RegExp(
                "^(?:" +
                    pattern.trim().replace(/\*{2,}\/|\*+|\?|[\\^$.[\]{}()+|]/g, (token) => {
                        if (token.endsWith("/") && token.startsWith("**")) return "(?:.*/)?";
                        if (token === "*") return "[^/]*";
                        if (token.startsWith("*")) return ".*";
                        if (token === "?") return "[^/]";
                        return "\\" + token;
                    }) +
                    ")$",
            ),
    );
    return (file) =>
        regexes.some((regex) => regex.test(file.replaceAll("\\", "/")) || regex.test(path.relative(baseDir, file).replaceAll("\\", "/")));
}

function isInside(relative) {
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export async function collectFixSources(linter) {
    if (typeof linter.options.source === "string") {
        return {
            sources: [{ id: "0", name: path.basename(linter.options.sourcefilepath || "Script.groovy"), text: linter.options.source }],
            excluded: new Set(),
        };
    }
    const { codeNarcBaseDir: baseDir, inputFileList, codeNarcExcludes } = linter.codeNarcCaller.execOpts;
    const canonicalBase = await fs.realpath(baseDir).catch(() => baseDir);
    const explicit = new Set(inputFileList);
    const isExcluded = explicitExclusion(explicit.size ? codeNarcExcludes : [], baseDir);
    const paths = await Promise.all(
        (linter.fileList ?? []).map(async (entry) => {
            const file = path.resolve(entry);
            if (!isInside(path.relative(baseDir, file)) || (explicit.size && !explicit.has(file))) return;

            // Request.relativise resolves symlinks before linting. Pattern fallback can report the alias instead.
            const target = await fs.realpath(file).catch(() => undefined);
            if (!target) return;
            const relative = path.relative(canonicalBase, target);
            const resolved = isInside(relative) ? path.resolve(baseDir, relative) : file;
            // SourceParser adds an empty row for every input, even when CodeNarc reports the canonical file.
            const alias = linter.lintResult.files[file];
            const id = alias && (alias.errors.length || !Object.hasOwn(linter.lintResult.files, resolved)) ? file : resolved;
            if (isExcluded(file) || isExcluded(resolved)) return { id, excluded: true };
            return { id, file, target };
        }),
    );
    const files = new Map();
    const excluded = new Set();
    for (const entry of paths.filter(Boolean)) {
        const { id, file, target } = entry;
        if (entry.excluded) {
            excluded.add(id);
            continue;
        }
        if (file !== id && linter.lintResult.files[file]?.errors.length === 0) excluded.add(file);
        if (!files.has(id)) files.set(id, { id, target, aliases: [], name: path.relative(baseDir, id).replaceAll("\\", "/") });
        files.get(id).aliases.push(file);
    }
    for (const id of files.keys()) excluded.delete(id);
    return { sources: [...files.values()], excluded };
}

export async function isFreshFixSource({ id, disk, target, aliases }) {
    const paths = [id, ...aliases];
    const resolved = await Promise.all(paths.map((file) => fs.realpath(file).catch(() => undefined)));
    if (resolved.some((file) => file !== target)) return false;
    const current = await fs.readFile(target).catch(() => undefined);
    return current?.equals(disk) === true;
}

// Keep a private overlay only while the normal scheduler needs it. Each staged path
// represents an already-selected logical file; no child scans the original tree for edits.
export class DeferredFixSources {
    candidates = new Map();
    unavailable = new Set();
    staged = new Map();
    directory;

    constructor(sources, baseDir, replacement, selected) {
        // Disk bytes belong to one fix attempt. Keep the lint-time identities reusable across fixErrors() calls.
        this.inputs = new Map(sources.map((source) => [source.id, { ...source }]));
        this.baseDir = baseDir;
        this.replacement = replacement;
        this.selected = selected;
    }

    async read(input) {
        if (input.id === "0" || Object.hasOwn(input, "disk")) return;
        input.disk = await fs.readFile(input.target).catch(() => undefined);
        if (!input.disk) return;
        const text = input.disk.toString("utf8");
        if (input.disk.equals(Buffer.from(text))) input.text = text;
    }

    async workingText(id) {
        const input = this.inputs.get(id);
        if (!input) return;
        await this.read(input);
        if (input.text !== undefined) return this.candidates.get(id) ?? this.replacement ?? input.text;
    }

    async stage() {
        this.directory ??= await fs.mkdtemp(path.join(os.tmpdir(), "ngl-fix-stage-")).catch(() => undefined);
        const entries = await Promise.all(
            [...this.inputs.values()].map(async (input) => {
                const { id } = input;
                if (this.unavailable.has(id)) return;
                const candidate = this.candidates.get(id);
                await this.read(input);
                const content = candidate ?? input.disk;
                const relative = path.relative(this.baseDir, id);
                if (!this.directory || content === undefined || !relative || !isInside(relative)) {
                    if (candidate !== undefined) this.unavailable.add(id);
                    return;
                }
                const staged = path.join(this.directory, relative);
                try {
                    if (!this.staged.has(id)) await fs.mkdir(path.dirname(staged), { recursive: true });
                    if (this.staged.get(id) !== content) await fs.writeFile(staged, content);
                    this.staged.set(id, content);
                    return [staged, id];
                } catch {
                    await fs.rm(staged, { force: true }).catch(() => {});
                    this.unavailable.add(id);
                }
            }),
        );
        const files = new Map(entries.filter(Boolean));
        return { baseDir: this.directory, files, paths: [...files.keys()] };
    }

    async close() {
        if (this.directory) await fs.rm(this.directory, { recursive: true, force: true });
    }
}

export async function writeSyntaxTemp(bytes, prefix) {
    const dir = await fs.mkdtemp(path.resolve(os.tmpdir(), prefix));
    const file = path.join(dir, "candidate.groovy");
    try {
        await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    } catch (error) {
        await removeSyntaxTemp(file);
        throw error;
    }
    return file;
}

export function removeSyntaxTemp(file) {
    return fs.rm(path.dirname(file), { recursive: true, force: true }).catch(() => {});
}

export function validationDiagnostic(id, stage, verdict) {
    const reason = verdict?.status === "syntax_error" ? "syntax_error" : "unavailable";
    const fixValidation = { stage, reason };
    if (reason === "syntax_error") {
        for (const key of ["line", "column"]) {
            if (Number.isInteger(verdict[key]) && verdict[key] > 0) fixValidation[key] = verdict[key];
        }
        if (stage === "candidate" && verdict.candidatePath) fixValidation.candidatePath = verdict.candidatePath;
    }
    const { line, column, candidatePath } = fixValidation;
    const coordinates = [line && `line ${line}`, column && `column ${column}`].filter(Boolean).join(", ");
    const location = coordinates ? ` (${coordinates})` : "";
    let msg = reason === "syntax_error" ? `Invalid Groovy syntax in the ${stage} source${location}.` : `Could not verify the ${stage} source syntax.`;
    if (verdict?.status === "valid") {
        msg = "Could not save fixes because the file changed or could not be read. No fixes were written.";
    } else {
        msg += " The original source is unchanged.";
    }
    if (stage === "candidate" && reason === "syntax_error") {
        msg += candidatePath ? ` Rejected candidate: ${candidatePath}` : " Could not save the rejected candidate to a temporary file.";
    }
    return { id, rule: "NglFixValidationError", severity: "error", line: stage === "original" ? (fixValidation.line ?? 0) : 0, msg, fixValidation };
}
