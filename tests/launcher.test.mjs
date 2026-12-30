import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function whichBash() {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? ["bash.exe"] : ["bash"];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch { /* not here */ }
    }
  }
  return "";
}

const here = path.dirname(fileURLToPath(import.meta.url));
const launcher = fs.readFileSync(path.join(here, "..", "bin", "opencode.cmd"), "utf8");

test("launcher clears inherited proxy variables before ensure and pins the controller proxy after", () => {
  const ensureAt = launcher.indexOf("ensure >nul 2>nul");
  assert.ok(ensureAt > 0, "launcher calls ensure");
  const before = launcher.slice(0, ensureAt);
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    assert.match(before, new RegExp(`set "${name}="\\r?\\n`), `${name} is cleared before the controller starts`);
  }
  const after = launcher.slice(ensureAt);
  assert.match(after, /if errorlevel 1 goto no_controller/);
  assert.match(after, /set "HTTP_PROXY=http:\/\/127\.0\.0\.1:41080"/);
  assert.match(after, /set "HTTPS_PROXY=http:\/\/127\.0\.0\.1:41080"/);
  assert.match(after, /set "NO_PROXY=localhost,127\.0\.0\.1,::1"/);
});

test("launcher warns instead of silently running the CLI unproxied when the controller fails", () => {
  assert.match(launcher, /:no_controller\r?\n/);
  assert.match(launcher, /egress controller did not start/);
  assert.match(launcher, /1>&2/);
  assert.match(launcher, /:no_controller[\s\S]*?\r?\n:plain\r?\n/);
});

// ---------------------------------------------------------------------------------------
// Linux launchers (bash). Checked as text here; they are run on Linux by CI/users.
// ---------------------------------------------------------------------------------------
const shLauncher = fs.readFileSync(path.join(here, "..", "bin", "opencode.sh"), "utf8");
const shHelper = fs.readFileSync(path.join(here, "..", "bin", "opencode-infinite.sh"), "utf8");
const shInstall = fs.readFileSync(path.join(here, "..", "install.sh"), "utf8");
const shUninstall = fs.readFileSync(path.join(here, "..", "uninstall.sh"), "utf8");

test("bash launcher: stays LF, clears proxy vars before ensure, pins the controller proxy after", () => {
  for (const [name, text] of [
    ["bin/opencode.sh", shLauncher],
    ["bin/opencode-infinite.sh", shHelper],
    ["install.sh", shInstall],
    ["uninstall.sh", shUninstall],
  ]) {
    assert.equal(text.includes("\r\n"), false, `${name} must use LF line endings`);
    assert.match(text, /^#!\/usr\/bin\/env bash\n/, `${name} starts with a bash shebang`);
  }
  const ensureAt = shLauncher.indexOf('"$CTL" ensure');
  assert.ok(ensureAt > 0, "bash launcher calls ensure");
  const before = shLauncher.slice(0, ensureAt);
  assert.match(before, /unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy/);
  const after = shLauncher.slice(ensureAt);
  assert.match(after, /HTTP_PROXY="http:\/\/127\.0\.0\.1:41080"/);
  assert.match(after, /HTTPS_PROXY="http:\/\/127\.0\.0\.1:41080"/);
  assert.match(after, /NO_PROXY="localhost,127\.0\.0\.1,::1"/);
  assert.match(after, /egress controller did not start/);
  // Interactive launches (and only those) add --standalone through run_interactive.
  assert.match(shLauncher, /run_interactive\(\)[\s\S]*?exec "\$OC_EXE" --standalone "\$@"/);
  assert.match(after, /""\)\n\s*run_interactive ;;/);
  assert.match(after, /\*\)\n\s*run_interactive "\$@" ;;/);
});

test("bash launcher never resolves to itself and keeps info/subcommand passthrough", () => {
  // The real CLI lookup compares each PATH candidate with this script's own resolved path.
  assert.match(shLauncher, /SELF="\$\(readlink -f "\$\{BASH_SOURCE\[0\]\}" 2>\/dev\/null/);
  assert.match(shLauncher, /\[ "\$cand" = "\$SELF" \] && continue/);
  for (const flag of ["--help", "--version", "--completions", "--wizard"]) {
    assert.ok(shLauncher.includes(flag), `${flag} passes through`);
  }
  assert.match(shLauncher, /upgrade\|update\|uninstall\|acp\|api\|debug\|auth\|mcp\|plugin\|models\|stats\|mini\|run\|session\|service\|serve\|reload\|machine\|pair\)/);
  assert.match(shLauncher, /XDG_DATA_HOME/);
});

test("bash helper, installer and uninstaller: paths, plugin entry and rc block markers", () => {
  assert.match(shHelper, /opencode-infinite-terminal\/app\/controller\/infinite-controller\.mjs/);
  assert.match(shHelper, /exec node "\$CTL" "\$@"/);
  const rcBlock = "# >>> opencode-infinite >>>";
  assert.ok(shInstall.includes(rcBlock) && shUninstall.includes(rcBlock));
  assert.ok(shInstall.includes("# <<< opencode-infinite <<<") && shUninstall.includes("# <<< opencode-infinite <<<"));
  assert.ok(shInstall.includes("./plugins/opencode-infinite-terminal"));
  assert.ok(shUninstall.includes("./plugins/opencode-infinite-terminal"));
  assert.match(shInstall, /bak-infinite-terminal-/);
  assert.match(shUninstall, /bak-infinite-terminal-/);
  assert.match(shInstall, /--no-path\)/);
  assert.match(shInstall, /--no-start\)/);
  assert.match(shUninstall, /--purge\)/);
  // install.sh checks Node.js 20+ and speaks Fedora.
  assert.match(shInstall, /\[ "\$NODE_MAJOR" -lt 20 \]/);
  assert.match(shInstall, /dnf install nodejs/);
  // Uninstall only kills a PID whose /proc cmdline is our controller.
  assert.match(shUninstall, /infinite-controller/);
});

test("bash scripts pass bash -n when bash is available", (t) => {
  const bash = whichBash();
  if (!bash) {
    t.skip("bash is not on PATH on this machine");
    return;
  }
  for (const name of ["opencode.sh", "opencode-infinite.sh"]) {
    const r = spawnSync(bash, ["-n", path.join(here, "..", "bin", name)], { encoding: "utf8" });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  }
  for (const name of ["install.sh", "uninstall.sh"]) {
    const r = spawnSync(bash, ["-n", path.join(here, "..", name)], { encoding: "utf8" });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  }
});
