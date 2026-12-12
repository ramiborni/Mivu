import { join } from "node:path";

export const project = join(import.meta.dir, "..");

/** Starts `mivu server` on a free loopback port and resolves once it reports its address. */
export async function launchServer(root: string, env: Record<string, string | undefined>) {
  const binary = Bun.env.MIVU_TEST_SERVER_BINARY;
  const child = Bun.spawn([
    ...(binary ? [binary] : [process.execPath, "src/server-cli.ts"]),
    "--root", root, "--port", "0",
  ], { cwd: project, env, stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const line = await Promise.race([
      (async () => {
        while (!output.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Mivu server exited before reporting its address.");
          output += decoder.decode(chunk.value, { stream: true });
        }
        return output.split("\n")[0];
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Mivu startup timed out.")), 10_000); }),
    ]);
    return {
      url: JSON.parse(line).url as string,
      close: async () => { child.kill(); await child.exited; },
    };
  } catch (error) {
    child.kill();
    await child.exited;
    throw new Error((error instanceof Error ? error.message : String(error)) + " " + await new Response(child.stderr).text());
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

/** Runs a command in the project folder and parses its standard output as JSON. */
export async function runJson(args: string[], env: Record<string, string | undefined>, cwd = project) {
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [exit, output, diagnostics] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  if (exit !== 0) throw new Error(args.join(" ") + " failed (" + exit + "): " + diagnostics + output);
  try { return JSON.parse(output); }
  catch { throw new Error(args.join(" ") + " printed invalid JSON: " + output + diagnostics); }
}
