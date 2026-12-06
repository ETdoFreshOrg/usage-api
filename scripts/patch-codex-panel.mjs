import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const [, , input, output] = process.argv;
if (!input || !output || input === output) throw Error("Supply the original panel and a separate output path");
const original = await readFile(input, "utf8");
const pin = "46aedbbc265ea1df5542c55565c3a475b2214d178a424515260c44e5de1e2e63";
if (createHash("sha256").update(original).digest("hex") !== pin) {
  throw Error("Unrecognized CLIProxyAPI panel build. Review the new bundle before patching.");
}

function replaceOnce(text, anchor, replacement) {
  if (text.split(anchor).length !== 2) throw Error("Panel anchor missing or ambiguous");
  return text.replace(anchor, replacement);
}

const script = await build({
  entryPoints: [fileURLToPath(new URL("./codex-panel-reset-bridge.mjs", import.meta.url))],
  platform: "browser", bundle: true, minify: true, write: false, legalComments: "inline",
});
const bridge = script.outputFiles[0].text;
if (/<\/script/i.test(bridge)) throw Error("Invalid inline bundle");
let patched = replaceOnce(original, "pk=async(e,t)=>{let n=Kg(e.auth_index??e.authIndex);",
  "pk=async(e,t)=>{const bridgeRevision=W.getConnectionRevision();let n=Kg(e.auth_index??e.authIndex);");
patched = replaceOnce(patched, "let u=Xg(l.plan_type??l.planType),d=ck(l.credits),f=tv(",
  "const bridgeSummaryAt=Date.now();let u=Xg(l.plan_type??l.planType),d=ck(l.credits),f=tv(");
patched = replaceOnce(patched, "v=c??i,y=sk(l,t);return{planType:",
  "v=c??i,y=sk(l,t);void globalThis.usageApiSaveCodexReset(W,bridgeRevision,n,o[`Chatgpt-Account-Id`],h,bridgeSummaryAt,p);return{planType:");
patched = replaceOnce(patched, 'async function MN(e){let t=kN((await jN(e,uN)).cedar_ember);if(!t)throw new vN(`malformed`);return t}',
  'async function MN(e){const revision=W.getConnectionRevision();const raw=(await jN(e,uN)).cedar_ember;let t=kN(raw);if(!t)throw new vN(`malformed`);void globalThis.usageApiSaveClaudeReset(W,revision,e,Date.now(),t,raw);return t}');
patched = replaceOnce(patched, "</head>", "<script>" + bridge + "</script></head>");
await writeFile(output, patched, { flag: "wx", mode: 0o600 });
