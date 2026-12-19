// `npm run setup`: the helpers, and one full run against a fake Wrangler and a fake Google.
// No Cloudflare account, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  nodeOk, nameProblem, tomlName, withName, hasGeminiSecret, deployedUrl, checkGeminiKey, isPocketAi,
} from "../scripts/setup-lib.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));

test("setup: Node version check", () => {
  assert.equal(nodeOk("v22.12.0"), true);
  assert.equal(nodeOk("v22.11.9"), false);
  assert.equal(nodeOk("v24.1.0"), true);
  assert.equal(nodeOk("v20.18.0"), false);
});

test("setup: Worker names follow the address rules", () => {
  assert.equal(nameProblem("pocket-ai-server"), null);
  assert.equal(nameProblem("my-ai-2"), null);
  assert.ok(nameProblem(""));
  assert.ok(nameProblem("My AI"));
  assert.ok(nameProblem("-ai"));
  assert.ok(nameProblem("ai-"));
  assert.ok(nameProblem("a".repeat(64)));
});

test("setup: reads and changes the name in wrangler.toml", () => {
  const toml = readFileSync(join(repo, "wrangler.toml"), "utf8");
  assert.equal(tomlName(toml), "pocket-ai-server");
  const local = withName(toml, "my-ai");
  assert.equal(tomlName(local), "my-ai");
  assert.match(local, /^# Your own settings/);
  assert.match(local, /binding = "KV"/, "keeps the rest of the config");
});

test("setup: finds the Gemini secret and the deployed address", () => {
  assert.equal(hasGeminiSecret('[{"name":"GEMINI_API_KEY","type":"secret_text"}]'), true);
  assert.equal(hasGeminiSecret('[{"name":"CF_API_TOKEN","type":"secret_text"}]'), false);
  assert.equal(hasGeminiSecret("not json"), false);
  const out = [
    '{"type":"wrangler-session","version":1}',
    '{"type":"deploy","version":1,"targets":["https://my-ai.me.workers.dev","schedule: 30 3 * * *"]}',
    "",
  ].join("\n");
  assert.equal(deployedUrl(out), "https://my-ai.me.workers.dev");
  assert.equal(deployedUrl('{"type":"wrangler-session"}'), null);
});

test("setup: checks a key with Google without using quota", async () => {
  let seen: { url: string; key: string | null } | undefined;
  const fake = (status: number) => async (url: string, init: { headers: Record<string, string> }) => {
    seen = { url, key: init.headers["x-goog-api-key"] };
    return new Response("{}", { status });
  };
  assert.equal(await checkGeminiKey("good", fake(200) as never), "ok");
  assert.equal(seen?.url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1");
  assert.equal(seen?.key, "good", "key goes in a header, not the URL");
  assert.equal(await checkGeminiKey("bad", fake(400) as never), "bad");
  assert.equal(await checkGeminiKey("bad", fake(403) as never), "bad");
  assert.equal(await checkGeminiKey("x", fake(503) as never), "offline");
  assert.equal(await checkGeminiKey("x", (async () => { throw new Error("offline"); }) as never), "offline");
});

test("setup: recognises a Pocket AI Server", async () => {
  const fake = (status: number, body: unknown) => async () => Response.json(body, { status });
  assert.equal(await isPocketAi("https://x.workers.dev", fake(401, { error: "unpaired" }) as never), true);
  assert.equal(await isPocketAi("https://x.workers.dev", fake(200, {}) as never), false);
  assert.equal(await isPocketAi("https://x.workers.dev", fake(401, { error: "nope" }) as never), false);
});

// ---------- one full run ----------

/** A fake `npx wrangler`: logs each call, and plays a brand-new account with no Worker yet. */
const FAKE_NPX = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
if (args[0] !== "wrangler") process.exit(2);
const cmd = args.slice(1, 3).join(" ");
if (cmd.startsWith("whoami")) { log({ args }); process.exit(0); }
if (cmd === "secret list") { log({ args }); process.exit(1); }
if (cmd.startsWith("deploy")) {
  log({ args });
  // Like Wrangler on a first deploy: write the new KV and D1 ids into the config it was given.
  const config = args[args.indexOf("-c") + 1];
  fs.appendFileSync(config, '\\n[[kv_namespaces]]\\nbinding = "KV"\\nid = "provisioned"\\n');
  fs.writeFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: "deploy", targets: [process.env.FAKE_URL] }) + "\\n");
  process.exit(0);
}
if (cmd === "secret put") {
  let stdin = "";
  process.stdin.on("data", (d) => (stdin += d));
  process.stdin.on("end", () => { log({ args, stdin }); process.exit(0); });
  return;
}
process.exit(3);
`;

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const a = server.address();
    resolve(`http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`);
  }));
}

/** Runs `npm run setup` in a scratch folder with a fake Wrangler, Google and Worker. */
async function runSetup(input: string) {
  const dir = mkdtempSync(join(tmpdir(), "pai-setup-test-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npx"), FAKE_NPX);
  chmodSync(join(bin, "npx"), 0o755);
  // A scratch copy of the repo's config, and a stand-in for installed dependencies.
  copyFileSync(join(repo, "wrangler.toml"), join(dir, "wrangler.toml"));
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "wrangler"), "");
  const logFile = join(dir, "calls.log");

  // Fake Google (accepts only "AIza-good") and a fake Worker (answers like a fresh one).
  const google = createServer((req, res) => {
    res.statusCode = req.headers["x-goog-api-key"] === "AIza-good" ? 200 : 400;
    res.end("{}");
  });
  const workerSrv = createServer((req, res) => {
    res.statusCode = req.url === "/v1/status" ? 401 : 404;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "unpaired", message: "Set the device up again." }));
  });
  const [googleUrl, workerUrl] = await Promise.all([listen(google), listen(workerSrv)]);

  try {
    const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, [join(repo, "scripts", "setup.mjs")], {
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, SETUP_ROOT: dir, GEMINI_BASE: googleUrl,
          FAKE_LOG: logFile, FAKE_URL: workerUrl,
        },
      });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code, out }));
      // Feed one answer at a time, as a person would.
      const lines = input.split(/(?<=\n)/);
      const feed = () => { const l = lines.shift(); if (l) { p.stdin.write(l); setTimeout(feed, 150); } else p.stdin.end(); };
      setTimeout(feed, 300);
    });
    const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    return { code, out, dir, calls, workerUrl };
  } finally {
    google.close();
    workerSrv.close();
  }
}

test("setup: a first run deploys, then saves the key through stdin only", { skip: process.platform === "win32" }, async () => {
  // Answers: name (new name), a wrong key, then the right one.
  const { code, out, dir, calls, workerUrl } = await runSetup("my-ai\nAIza-wrong\nAIza-good\n");

  assert.equal(code, 0, out);
  assert.match(out, /Google didn't accept that key/);
  assert.match(out, /Key checked with Google/);
  assert.match(out, /Your Worker is running/);
  assert.ok(out.includes(workerUrl), "prints the address");
  assert.ok(!out.includes("AIza-good"), "never prints the key");

  // A new name goes into wrangler.local.toml, which keeps the new ids; wrangler.toml is left alone.
  assert.ok(existsSync(join(dir, "wrangler.local.toml")));
  const local = readFileSync(join(dir, "wrangler.local.toml"), "utf8");
  assert.equal(tomlName(local), "my-ai");
  assert.match(local, /id = "provisioned"/);
  assert.equal(readFileSync(join(dir, "wrangler.toml"), "utf8"), readFileSync(join(repo, "wrangler.toml"), "utf8"));

  const names = calls.map((c) => c.args.slice(1, 3).join(" "));
  assert.ok(names.indexOf("deploy -c") < names.indexOf("secret put"), "deploys before saving the secret");
  const put = calls.find((c) => c.args[1] === "secret" && c.args[2] === "put");
  assert.deepEqual(put.args, ["wrangler", "secret", "put", "GEMINI_API_KEY", "-c", "wrangler.local.toml"]);
  assert.equal(put.stdin, "AIza-good", "the key reaches Wrangler on stdin");
  for (const c of calls) assert.ok(!c.args.join(" ").includes("AIza"), "the key is never an argument");
});

test("setup: with the default name, wrangler.toml stays as tracked, so git pull won't conflict", { skip: process.platform === "win32" }, async () => {
  // Answers: Enter for the default name, Enter to skip the key.
  const { code, out, dir, calls } = await runSetup("\n\n");

  assert.equal(code, 0, out);
  assert.match(out, /pick a workers\.dev subdomain/);
  assert.match(out, /Skipped/);
  assert.ok(!existsSync(join(dir, "wrangler.local.toml")));
  assert.equal(readFileSync(join(dir, "wrangler.toml"), "utf8"), readFileSync(join(repo, "wrangler.toml"), "utf8"),
    "the ids Wrangler wrote are taken out again");
  const deploy = calls.find((c) => c.args[1] === "deploy");
  assert.deepEqual(deploy.args, ["wrangler", "deploy", "-c", "wrangler.toml"]);
  assert.ok(!calls.some((c) => c.args[1] === "secret" && c.args[2] === "put"), "no key, no secret");
});
