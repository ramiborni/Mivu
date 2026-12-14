import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signature } from "../src/destinations";

// The README's signature-verification snippets, checked against the signing code that delivers webhooks.
const readme = await Bun.file(join(import.meta.dir, "..", "README.md")).text();
const block = (language: string, marker: string) => {
  const found = [...readme.matchAll(new RegExp("```" + language + "\\n([\\s\\S]*?)```", "g"))].map((match) => match[1]!)
    .find((code) => code.includes(marker));
  if (!found) throw new Error(`README has no ${language} block with ${marker}`);
  return found;
};

const now = 1_800_000_000;
const body = JSON.stringify({ deliveryId: "d-1", event: "action.waiting", workspace: "acme", note: "café ✓" });
const cases = [
  { name: "current secret", header: signature(["whsec_new"], now, body), body, secrets: ["whsec_new"], ok: true },
  { name: "previous secret during rotation", header: signature(["whsec_new", "whsec_old"], now, body), body, secrets: ["whsec_old"], ok: true },
  { name: "wrong secret", header: signature(["whsec_new"], now, body), body, secrets: ["whsec_other"], ok: false },
  { name: "changed body", header: signature(["whsec_new"], now, body), body: body.replace("acme", "globex"), secrets: ["whsec_new"], ok: false },
  { name: "older than 5 minutes", header: signature(["whsec_new"], now - 301, body), body, secrets: ["whsec_new"], ok: false },
  { name: "5 minutes old", header: signature(["whsec_new"], now - 300, body), body, secrets: ["whsec_new"], ok: true },
  { name: "no v1", header: "t=" + now, body, secrets: ["whsec_new"], ok: false },
  { name: "garbage", header: "nonsense", body, secrets: ["whsec_new"], ok: false },
];

test("the README's TypeScript snippet verifies Mivu's signatures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mivu-snippet-"));
  try {
    await Bun.write(join(dir, "verify.ts"), block("ts", "verifyMivuSignature"));
    const { verifyMivuSignature } = await import(join(dir, "verify.ts"));
    for (const item of cases) {
      expect({ name: item.name, ok: verifyMivuSignature(item.header, item.body, item.secrets, now) }).toEqual({ name: item.name, ok: item.ok });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const python = Bun.env.MIVU_TEST_PYTHON ?? "python";
const pythonFound = Bun.which(python) !== null;
const required = (Bun.env.MIVU_SDK_REQUIRE ?? "").split(",").some((name) => ["python", "all"].includes(name.trim()));

test.skipIf(!pythonFound && !required)("the README's Python snippet verifies Mivu's signatures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mivu-snippet-"));
  try {
    await Bun.write(join(dir, "verify.py"), block("python", "verify_mivu_signature") + `
import json, sys
for item in json.loads(sys.stdin.buffer.read().decode("utf-8")):
    print(json.dumps(verify_mivu_signature(item["header"], item["body"].encode("utf-8"), item["secrets"], now=${now})))
`);
    const child = Bun.spawn([python, "-I", join(dir, "verify.py")], { stdin: new Blob([JSON.stringify(cases)]), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out.trim().split(/\r?\n/).map((line, index) => ({ name: cases[index]!.name, ok: JSON.parse(line) })))
      .toEqual(cases.map(({ name, ok }) => ({ name, ok })));
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30_000);
