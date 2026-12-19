#!/usr/bin/env node
// `npm run setup`: deploys Pocket AI Server to your Cloudflare account in one go.
//
// It installs the dependencies, signs you in to Cloudflare, asks for a Worker name (first time
// only), asks for your Gemini key without showing it and checks it with Google, deploys, saves the
// key as a Cloudflare secret, and prints your Worker's address. Run it again to update.
//
// The key goes from your keyboard to Google (to check it) and to Wrangler's stdin (to save it).
// It's never written to a file, put on a command line, or printed.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import {
  nodeOk, nameProblem, tomlName, withName, hasGeminiSecret, deployedUrl, checkGeminiKey, isPocketAi,
} from "./setup-lib.mjs";

// SETUP_ROOT and GEMINI_BASE exist for the tests (a scratch folder and a fake Google).
const root = process.env.SETUP_ROOT || fileURLToPath(new URL("..", import.meta.url));
process.chdir(root);

const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = c(32), dim = c(2), bold = c(1), red = c(31), violet = c(35);
const ok = (s) => console.log(`${green("✓")} ${s}`);
const info = (s) => console.log(dim(s));
const fail = (s) => { console.error(`${red("✗")} ${s}`); process.exit(1); };

const win = process.platform === "win32";
const NPX = win ? "npx.cmd" : "npx";
const NPM = win ? "npm.cmd" : "npm";
// Node needs a shell to run .cmd files on Windows. Every argument here is ours or validated.
const opts = { shell: win, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } };

/** Runs a command with the terminal attached, so its own prompts and browser sign-in work. */
function run(cmd, args, extra = {}) {
  const r = spawnSync(cmd, args, { ...opts, stdio: "inherit", ...extra });
  return r.status === 0;
}

/** Runs a command quietly and returns its output. */
function capture(cmd, args) {
  const r = spawnSync(cmd, args, { ...opts, encoding: "utf8" });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

const rl = () => createInterface({ input: process.stdin, output: process.stdout });

// When answers are piped in (not a terminal), read them from one shared reader, so a line that
// arrives early isn't lost between questions.
let piped;
function nextLine() {
  piped ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  return piped.next().then((r) => (r.done ? "" : r.value.trim()));
}

async function ask(question, fallback = "") {
  const prompt = `${violet("?")} ${question} ${fallback ? dim(`(${fallback}) `) : ""}`;
  let a;
  if (process.stdin.isTTY) {
    const r = rl();
    a = (await r.question(prompt)).trim();
    r.close();
  } else {
    process.stdout.write(prompt);
    a = await nextLine();
    process.stdout.write("\n");
  }
  return a || fallback;
}

/** Reads a line without echoing it. Pasting works; nothing appears on screen. */
function askHidden(question) {
  process.stdout.write(`${violet("?")} ${question} ${dim("(hidden) ")}`);
  if (!process.stdin.isTTY) return nextLine().then((a) => { process.stdout.write("\n"); return a; });
  return new Promise((resolve) => {
    let value = "";
    const { stdin } = process;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); } // Ctrl-C
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main() {
  console.log(`\n${bold("Pocket AI Server setup")}\n`);

  // 1. Node
  if (!nodeOk(process.version)) {
    fail(`Node ${process.version} is too old. Install Node.js 22.12 or newer: https://nodejs.org` +
      `\n  On a Mac with Homebrew: brew install node@22`);
  }
  ok(`Node ${process.version.slice(1)} found`);

  // 2. Dependencies
  if (!existsSync(join("node_modules", ".bin", win ? "wrangler.cmd" : "wrangler"))) {
    info("Installing dependencies…");
    if (!run(NPM, ["ci", "--no-audit", "--no-fund"])) fail("npm ci failed. Check the messages above.");
  }
  ok("Dependencies installed");

  // 3. Cloudflare sign-in
  if (!capture(NPX, ["wrangler", "whoami", "--json"]).ok) {
    info("Signing in to Cloudflare. Your browser opens; choose Allow.");
    if (!run(NPX, ["wrangler", "login"]) || !capture(NPX, ["wrangler", "whoami", "--json"]).ok) {
      fail("Couldn't sign in to Cloudflare. Run `npx wrangler login` and try again.");
    }
  }
  ok("Signed in to Cloudflare");

  // 4. Which config and Worker
  const local = existsSync("wrangler.local.toml");
  let config = local ? "wrangler.local.toml" : "wrangler.toml";
  let name = tomlName(readFileSync(config, "utf8")) ?? "pocket-ai-server";
  const secrets = capture(NPX, ["wrangler", "secret", "list", "--format", "json", "-c", config]);
  const exists = secrets.ok;

  if (local) {
    ok(`Using wrangler.local.toml (Worker ${bold(name)})`);
  } else if (exists) {
    ok(`Updating your Worker ${bold(name)}`);
  } else {
    info("The Worker name is part of its address. Pick it now: changing it later means setting up every device again.");
    for (;;) {
      const want = (await ask("Worker name", name)).toLowerCase();
      const problem = nameProblem(want);
      if (!problem) { name = want; break; }
      console.log(red(`  ${problem}`));
    }
    if (name !== tomlName(readFileSync("wrangler.toml", "utf8"))) {
      writeFileSync("wrangler.local.toml", withName(readFileSync("wrangler.toml", "utf8"), name));
      config = "wrangler.local.toml";
      ok(`Saved the name in wrangler.local.toml (not tracked by git)`);
    }
  }

  // 5. Gemini key
  let key = "";
  if (exists && hasGeminiSecret(secrets.out)) {
    ok("Gemini key already saved as a Cloudflare secret");
  } else {
    info(exists
      ? "Paste your Gemini API key, or press Enter to keep the key you saved on a setup page."
      : "Paste your Gemini API key from https://aistudio.google.com/apikey, or press Enter to add it later from a device's setup page.");
    for (let tries = 0; tries < 3; tries++) {
      key = await askHidden("Gemini API key");
      if (!key) { info("Skipped. You can paste the key on a device's setup page."); break; }
      const verdict = await checkGeminiKey(key, fetch, process.env.GEMINI_BASE);
      if (verdict === "ok") { ok("Key checked with Google"); break; }
      if (verdict === "offline") {
        const yes = (await ask("Couldn't reach Google to check the key. Save it anyway? (y/N)")).toLowerCase();
        if (yes === "y" || yes === "yes") break;
        key = "";
        continue;
      }
      console.log(red("  Google didn't accept that key. Copy it again from AI Studio."));
      key = "";
    }
  }

  // 6. Deploy
  if (!exists) {
    info("On a new Cloudflare account, Wrangler first asks you to pick a workers.dev subdomain. It's the last part of your address, the same for all your Workers.");
  }
  info("Deploying…");
  // On a first deploy, Wrangler creates the KV namespace and D1 database and writes their ids into
  // the config. Later deploys find them without the ids, so when that config is the tracked
  // wrangler.toml, put it back as it was: then `git pull` never conflicts with it.
  const tracked = config === "wrangler.toml" ? readFileSync(config, "utf8") : null;
  const dir = mkdtempSync(join(tmpdir(), "pocket-ai-setup-"));
  const outFile = join(dir, "wrangler-output.json");
  const deployed = run(NPX, ["wrangler", "deploy", "-c", config], {
    env: { ...opts.env, WRANGLER_OUTPUT_FILE_PATH: outFile },
  });
  const url = existsSync(outFile) ? deployedUrl(readFileSync(outFile, "utf8")) : null;
  rmSync(dir, { recursive: true, force: true });
  if (tracked !== null && readFileSync(config, "utf8") !== tracked) writeFileSync(config, tracked);
  if (!deployed) fail("The deploy failed. Check the messages above, then run `npm run setup` again.");
  ok("Deployed");

  // 7. Save the key as a secret (piped to Wrangler's stdin, never on the command line)
  if (key) {
    const saved = await new Promise((resolve) => {
      const p = spawn(NPX, ["wrangler", "secret", "put", "GEMINI_API_KEY", "-c", config], {
        ...opts, stdio: ["pipe", "ignore", "inherit"],
      });
      p.on("close", (code) => resolve(code === 0));
      p.stdin.end(key);
    });
    key = "";
    if (!saved) fail("Couldn't save the key. Run `npx wrangler secret put GEMINI_API_KEY" + (config === "wrangler.toml" ? "" : ` -c ${config}`) + "` and paste it there.");
    ok("Key saved as a Cloudflare secret");
  }

  // 8. Check it answers. A brand-new workers.dev address can take a minute to appear.
  let running = false;
  if (url) {
    for (let i = 0; i < 5 && !running; i++) {
      running = await isPocketAi(url);
      if (!running) await new Promise((r) => setTimeout(r, 3000));
    }
    if (running) ok("Your Worker is running");
  }

  // 9. Done
  console.log(`\n  Your Worker: ${violet(url ?? `https://${name}.<your-subdomain>.workers.dev`)}\n`);
  if (!running) console.log("  Open it in a browser. \"Your Worker is running\" means it worked. A new address can take a minute.");
  console.log("  Next, connect a device: https://github.com/probaldas/pocket-ai-server#connect-your-devices");
  if (config === "wrangler.local.toml") console.log(dim("  To deploy by hand later: npm run deploy:local"));
  console.log("");
}

main().then(() => process.exit(0), (e) => fail(e?.message ?? String(e)));
