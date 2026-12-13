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
                    pattern.trim().replace(/\*+|\?|[\\^$.[\]{}()+|]/g, (token) => {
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

export async function collectFixSources(linter, source, selected) {
    if (selected?.size === 0) return [];
    if (typeof linter.options.source === "string") {
        return [{ id: "0", name: path.basename(linter.options.sourcefilepath || "Script.groovy"), text: source }];
    }
    // fixErrors refreshes options, but its diagnostics belong to the original CodeNarc request.
    const { codeNarcBaseDir: baseDir, inputFileList, codeNarcExcludes } = linter.codeNarcCaller.execOpts;
    const canonicalBase = await fs.realpath(baseDir).catch(() => baseDir);
    const explicit = new Set(inputFileList);
    const isExcluded = explicitExclusion(explicit.size ? codeNarcExcludes : [], baseDir);
    const paths = await Promise.all(
        (linter.fileList ?? []).map(async (entry) => {
            const file = path.resolve(entry);
            if (explicit.size && (!explicit.has(file) || isExcluded(file))) return;

            // Request.relativise resolves symlinks before linting. Use the same result key,
            // but honor an exclusion on either the input alias or the reported file.
            const canonical = await fs.realpath(file).catch(() => file);
            const relative = path.relative(canonicalBase, canonical);
            const insideBase = relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
            const resolved = insideBase ? path.resolve(baseDir, relative) : file;
            // An Ant match is selected by its lexical path, even if its symlink target is outside the root.
            if (!explicit.size && !insideBase) {
                const alias = path.relative(baseDir, file);
                if (alias === ".." || alias.startsWith(".." + path.sep) || path.isAbsolute(alias)) return;
            }
            if (isExcluded(resolved)) return;
            // The pattern fallback reports aliases when a match points outside the base directory.
            const id = Object.hasOwn(linter.lintResult.files, file) ? file : resolved;
            if (!selected || selected.has(id)) return id;
        }),
    );
    const files = new Set(paths.filter(Boolean));
    return Promise.all(
        Array.from(files, async (id) => {
            const disk = await fs.readFile(id).catch(() => undefined);
            const text = disk && (source ?? disk.toString("utf8"));
            return { id, name: path.relative(baseDir, id).replaceAll("\\", "/"), disk, text, originalPath: source == null ? id : undefined };
        }),
    );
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
