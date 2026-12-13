import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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
