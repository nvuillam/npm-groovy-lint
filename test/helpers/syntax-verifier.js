import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { JavaCaller } from "java-caller";
import { CodeNarcCaller } from "../../lib/codenarc-caller.js";

let javaResolution;

async function resolveJava() {
    const { javaCallerOptions } = new CodeNarcCaller([], "unknown", [], {}, {});
    const java = new JavaCaller(javaCallerOptions.codeNarcJava);
    const { PATH, JAVA_HOME } = process.env;
    try {
        // Use the same JDK selection as the CLI. Spawn ourselves because JavaCaller.run()
        // closes stdin in pipe mode and cannot stream stderr from a detached server.
        await java.manageJavaInstall();
        return java;
    } finally {
        for (const [key, value] of Object.entries({ PATH, JAVA_HOME })) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

async function jarCommand(args) {
    const java = await (javaResolution ??= resolveJava());
    return [java.javaExecutableFromNodeJavaCaller ?? java.javaExecutable, java.buildArguments("", args, false)];
}

export async function runJar(args, input) {
    const [executable, argv] = await jarCommand(args);
    const result = spawnSync(executable, argv, { input, encoding: "utf8", timeout: 30000, windowsHide: true });
    if (result.error) throw result.error;
    return result;
}

export async function startSyntaxServer(cwd) {
    // Port zero binds an unused port. Keep the token and the child private to this suite.
    const [executable, args] = await jarCommand(["--server", "--port", "0", "--tokenfile", path.join(cwd, "server.token")]);
    const child = spawn(executable, args, { cwd, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    const closed = new Promise((resolve) => child.once("close", resolve));
    const stop = async () => {
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
    };
    try {
        const port = await new Promise((resolve, reject) => {
            let stderr = "";
            const deadline = AbortSignal.timeout(30000);
            deadline.addEventListener("abort", () => reject(new Error(`CodeNarc server did not start: ${stderr}`)), { once: true });
            child.once("error", reject);
            child.once("close", (status) => reject(new Error(`CodeNarc server stopped (${status}): ${stderr}`)));
            child.stderr.setEncoding("utf8").on("data", (chunk) => {
                stderr += chunk;
                const port = /Listening on 127\.0\.0\.1:(\d+) hit Ctrl\+C to exit/.exec(stderr)?.[1];
                if (port) resolve(Number(port));
            });
        });
        return { port, stop };
    } catch (error) {
        await stop();
        throw error;
    }
}
