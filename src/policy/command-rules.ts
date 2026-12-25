// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * What Mendit knows about programs, as data. commands.ts holds the logic that
 * applies it. To teach Mendit about a program, add it to a table here.
 */

export type CommandClass =
  | "read"
  | "test"
  | "build"
  | "execute"
  | "write"
  | "destructive"
  | "network"
  | "install"
  | "git_write"
  | "git_push"
  | "publish"
  | "privileged"
  | "persistence"
  | "catastrophic"
  | "interactive"
  | "long_running"
  | "unknown"
  | "complex"
  | "secret_read"
  | "outside_read"
  | "outside_write"
  | "remote_exec"
  /** Writes git's own files. */
  | "git_internal"
  /** Writes a file whose edits always need approval: Mendit's policy, CI, lockfiles. */
  | "protected_write"
  /** Gives a credential file to a program that may show or send it. */
  | "secret_use";

const list = (s: string) => new Set(s.trim().split(/\s+/));

// ---------------------------------------------------------------------------
// What a program does
// ---------------------------------------------------------------------------

/** Only read or print. Options that break that promise are in WRITING_OPTIONS and RUNNING_OPTIONS. */
export const READ_ONLY = list(`
  ls dir cat type head tail wc pwd cd echo printf true false which where whereis whoami date uname hostname file stat du df tree
  grep egrep fgrep rg ag ack sort uniq cut tr awk gawk sed jq yq diff cmp comm basename dirname realpath readlink ps sleep test seq
  md5sum sha1sum sha256sum shasum cksum nl tac od xxd hexdump strings column fold fmt expand look paste join rev less more base64 base32
  get-childitem gci get-content gc get-location gl select-string sls get-item gi test-path measure-object write-output write-host
  get-command gcm get-process gps get-date resolve-path split-path format-table format-list select-object sort-object where-object
  foreach-object findstr cls clear pushd popd set-location sl history ver systeminfo nproc free uptime id groups env printenv tput locale
  ping nslookup dig host traceroute tracert`);

/** Shell builtins that only steer the script itself. */
export const SHELL_BUILTINS = list(": [ [[ exit return break continue shift wait read let expr");
/** Builtins that set variables or options for later commands. */
export const DECLARATIONS = list("export set unset declare local readonly shopt setopt ulimit umask set-variable $env typeset");

/** Arguments are plain text, never file names. */
export const TEXT_ONLY = new Set([...SHELL_BUILTINS, ...list("echo printf write-output write-host tr seq true false sleep date basename dirname split-path")].filter((p) => !p.startsWith("[")));
/** Name files without showing what is in them, so pointing them at a credential file leaks nothing. */
export const NAMES_ONLY = list(`
  [ [[ ls dir test stat file du tree realpath readlink which where whereis cd pushd popd set-location sl wc md5sum sha1sum sha256sum shasum cksum
  get-childitem gci get-item gi test-path resolve-path`);
/** Pack or unpack files. */
export const ARCHIVERS = list("tar zip unzip 7z gzip gunzip bzip2 xz zstd");
/** Show, pack, or send the content of the files they are given (besides READ_ONLY programs). */
export const SHOWS_CONTENT = new Set([...ARCHIVERS, ...list("dd uuencode")]);
/** Load an env file for the program they start; they don't print it. */
export const ENV_LOADERS = list("dotenv dotenvx env-cmd");

/** Every operand is a file, whatever it looks like. */
export const FILE_OPERANDS = list(`
  cat type head tail less more file wc nl tac od xxd hexdump strings base64 base32 get-content gc get-item gi test-path ls dir tree du
  sort uniq cut column fold fmt expand paste join rev diff cmp comm stat md5sum sha1sum sha256sum shasum cksum`);

/** Take a script or pattern before their files: the option letters that supply it instead, and options with a separate value. */
export const PATTERN_FIRST: Record<string, { script?: RegExp; values?: RegExp }> = {
  ...Object.fromEntries(["grep", "egrep", "fgrep", "rg", "ag", "ack"].map((p) => [p, { script: /^(?:-[a-zA-Z]*?[ef]|--regexp=?|--file=?)(.*)$/, values: /^(-[ABCmdDgtT]|--(after-|before-)?context|--glob|--type|--max-count)$/ }])),
  findstr: {},
  "select-string": {},
  sls: {},
  sed: { script: /^(?:-[a-zA-Z]*?[ef]|--expression=?|--file=?)([\s\S]*)$/, values: /^-l$/ },
  awk: { script: /^(?:-f|--file=?)(.*)$/, values: /^(-[vF]|--assign|--field-separator)$/ },
  gawk: { script: /^(?:-f|--file=?)(.*)$/, values: /^(-[vFi]|--assign|--field-separator|--include)$/ },
  jq: { script: /^(?:-f|--from-file=?)(.*)$/, values: /^--indent$/ },
  yq: { values: /^(-o|-p|-I)$/ },
};

/** Options of READ_ONLY programs whose value is a file they write. */
export const WRITING_OPTIONS: Record<string, RegExp> = {
  sort: /^(?:-[a-zA-Z]*?o|--o[a-z]*=?)(.*)$/,
  tree: /^-o(.*)$/,
  find: /^-(?:fprint0?|fprintf|fls)()$/,
};
/** Options of READ_ONLY programs whose value is a program they run. */
export const RUNNING_OPTIONS: Record<string, RegExp> = {
  sort: /^--co[a-z-]*=?(.*)$/,
  rg: /^--(?:pre|hostname-bin)(?:=(.*))?$/,
};
/** Write to their second operand: `uniq in out`. */
export const SECOND_OPERAND_WRITTEN = list("uniq xxd");
/** Edit the files they are given instead of printing them. */
export const IN_PLACE: Record<string, RegExp> = { sed: /^(-[a-zA-Z]*i|--in-place)/, yq: /^(-[a-zA-Z]*i|--inplace)/, gawk: /^(-i|--include=?)$/ };

export const DESTRUCTIVE = list("rm rmdir del erase rd remove-item ri shred truncate unlink");
export const COPY = list("cp copy copy-item cpi xcopy robocopy install");
export const MOVE = list("mv move move-item mi rename ren ln");
export const WRITE = new Set([...COPY, ...MOVE, ...list("touch mktemp mkdir md tee chmod chown chgrp set-content add-content new-item ni out-file patch")]);
export const ARCHIVE_FILE = /\.(tar|tgz|tbz2?|txz|zip|7z|gz|bz2|xz|zst)$/i;

export const NETWORK = list("curl wget invoke-webrequest iwr invoke-restmethod irm ssh scp sftp rsync ftp telnet nc netcat ncat nmap socat http https aria2c");
export const REMOTE_SHELLS = list("ssh scp sftp rsync telnet ftp");
export const POSIX_SHELLS = list("sh bash zsh dash ksh fish");
/** Programs that run whatever text they are given. */
export const RUNS_CODE = new Set([...POSIX_SHELLS, ...list("python python3 py node deno bun perl ruby php pwsh powershell cmd iex invoke-expression eval source .")]);
/** Interpreters, with the option letters that take code on the command line. */
export const INTERPRETERS: Record<string, string> = {
  python: "c", python3: "c", py: "c", pypy: "c", pypy3: "c",
  node: "ep", bun: "ep", deno: "", ruby: "e", perl: "eE", php: "rBR", lua: "e", rscript: "e", java: "", "dotnet-script": "",
};
export const REPLS = list("irb ghci psql mysql sqlite3 redis-cli mongo mongosh");
export const CATASTROPHIC = list("mkfs fdisk parted diskpart format shutdown reboot halt poweroff init");
export const PERSISTENCE = list("crontab schtasks setx launchctl reg regedit mendit");
export const SYSTEM_PM = list("apt apt-get aptitude dpkg yum dnf zypper pacman apk brew port choco winget scoop snap flatpak nix-env");
export const INTERACTIVE = list("vim vi nvim nano emacs pico ed top htop btop man watch mc tmux screen");
export const TEST_RUNNERS = list("pytest jest vitest mocha ava tap rspec phpunit ctest tox nox karma playwright cypress bats");
export const BUILD_TOOLS = list(`
  tsc eslint prettier ruff black isort mypy pyright flake8 pylint gofmt rustfmt clang-format biome stylelint cmake ninja javac kotlinc swiftc
  gcc g++ clang clang++ cc tsx esbuild vite webpack rollup turbo nx`);
export const FORMATTERS = list("prettier black isort gofmt rustfmt clang-format");
export const DEV_SERVERS = list("uvicorn gunicorn flask rails next nuxt astro ng expo nodemon webpack-dev-server http.server http-server serve live-server");
export const TASK_RUNNERS = list("mvn gradle gradlew ./gradlew dotnet make just task rake ant sbt bazel meson");
export const DEPLOY_CLIS = list("kubectl helm terraform tofu pulumi aws gcloud az vercel netlify fly flyctl heroku firebase wrangler serverless sam cdk ansible-playbook");
export const DEPLOY_READ_SUBCMDS = list("get describe list ls show plan status version logs whoami validate fmt init output");
export const PROCESS_KILLERS = list("kill pkill killall taskkill stop-process spps");
export const OPENERS = list("code open start xdg-open explorer invoke-item ii");
/** Use `/x` for options, so a short `/word` is not a path. */
export const SLASH_OPTIONS = list("del erase rd rmdir dir copy xcopy robocopy move type findstr attrib format md mkdir");

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** Commands whose output is a password or token. Matched against the program and its arguments. */
export const PRINTS_CREDENTIALS = [
  /^gh auth (token\b|status\b.*(-t\b|--show-token))/,
  /^git credential(-\S+)? (fill|get)\b/,
  /^aws configure (get|export-credentials)\b/,
  /^gcloud auth (application-default )?print-/,
  /^az account get-access-token\b/,
  /^security (find-(generic|internet)-password|dump-keychain|export)\b/,
  /^npm (config|c) get .*(_auth|token|password)/i,
];
/** The credential file after these options is loaded into the program's environment, never shown. */
export const ENV_FILE_OPTION = /^--env-file(=|$)/;
/** The credential file after these options is used as a key or certificate, not sent as data. */
export const KEY_OPTION = /^(-i|-E|--identity|--cert|--key|--cacert|--private-key)$/;

// ---------------------------------------------------------------------------
// Environment variables that change what a command runs
// ---------------------------------------------------------------------------

/** The value is itself a command. */
export const ENV_COMMAND = /^(GIT_(SSH_COMMAND|SSH|EXTERNAL_DIFF|PAGER|EDITOR|SEQUENCE_EDITOR|ASKPASS|PROXY_COMMAND)|(MAN|SYSTEMD_)?PAGER|EDITOR|VISUAL|BROWSER|LESSOPEN|LESSCLOSE|PROMPT_COMMAND)$/;
/** The value makes programs load other code. */
export const ENV_LOADS_CODE = /^(LD_(PRELOAD|LIBRARY_PATH|AUDIT)|DYLD_\w+|BASH_ENV|ENV|NODE_OPTIONS|NODE_PATH|PYTHON(STARTUP|PATH|HOME)|PERL5?(OPT|LIB|DB)|RUBY(OPT|LIB)|GIT_CONFIG\w*|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|JAVA_TOOL_OPTIONS|PATH)$/;

// ---------------------------------------------------------------------------
// Code on the command line
// ---------------------------------------------------------------------------

/** Function names that run their first string argument as a command. */
export const CODE_RUNS = /(^|\.)(system|popen|exec\w*|spawn\w*|run|call|check_output|check_call|shell_exec|passthru|getoutput)$/i;
/** Function names that delete the path in their first string argument. */
export const CODE_DELETES = /(^|\.)(rmtree|rmSync|rm|rmdir\w*|unlink\w*|rimraf|rm_rf|rm_r|removedirs)$|(^|\.)os\.remove$/;

/** Function names that write to the path in their first string argument. */
export const CODE_WRITES = /(^|\.)(writeFile\w*|appendFile\w*|createWriteStream|outputFile\w*|file_put_contents)$/;
/** Function names that open the path in their first string argument, and what follows it when they open it for writing. */
export const CODE_OPENS = /(^|\.)(f?open|openSync|Path)$/;
export const CODE_WRITE_MODE = /^\s*(,\s*(mode\s*=\s*)?["'][rbt]*[wax+][bt+]*["']|\)\s*\.(write_(text|bytes)\(|open\(\s*["'][rbt]*[wax+]))/;

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** Subcommands whose class doesn't depend on their options. */
export const GIT_SUBCOMMANDS: Record<string, CommandClass[]> = {
  ...Object.fromEntries(
    `status diff log show blame rev-parse ls-files ls-tree describe shortlog grep cat-file rev-list merge-base name-rev whatchanged
     count-objects check-ignore check-attr for-each-ref show-ref show-branch cherry diff-tree diff-index diff-files range-diff var help version --version`
      .split(/\s+/)
      .map((s) => [s, ["read"]]),
  ),
  ...Object.fromEntries("add mv merge cherry-pick revert apply am init notes sparse-checkout update-index gc maintenance".split(" ").map((s) => [s, ["git_write"]])),
  fetch: ["network"],
  "ls-remote": ["network"],
  pull: ["network", "git_write"],
  clone: ["network", "git_write"],
  lfs: ["network", "git_write"],
};
/** Show file content, so a credential file named here would be printed. */
export const GIT_SHOWS_CONTENT = list("show diff blame cat-file grep archive diff-tree diff-index diff-files range-diff whatchanged");
/** `git -c` settings that only change appearance or defaults. Anything else may run a program. */
export const GIT_HARMLESS_CONFIG =
  /^(color\.|column\.|advice\.|user\.|author\.|committer\.|log\.|status\.|i18n\.|init\.defaultbranch|safe\.directory|commit\.gpgsign|tag\.gpgsign|http\.(postbuffer|version|lowspeed)|pull\.|push\.default|rebase\.auto|merge\.(ff|conflictstyle|renamelimit)|fetch\.|diff\.(algorithm|renames?|renamelimit|context|noprefix|mnemonicprefix|colormoved)|core\.(quotepath|autocrlf|eol|safecrlf|longpaths|ignorecase|filemode|symlinks|abbrev|whitespace|commentchar|precomposeunicode)$)/i;
/** Settings that make git run a program later. */
export const GIT_CONFIG_RUNS = /hookspath|fsmonitor|sshcommand|askpass|credential|^alias\.|pager|editor|\.(command|textconv|driver|cmd|clean|smudge|process|program|proxy|helper|uploadpack|receivepack)$|external/i;
/** Options that make a read-only subcommand run a program. */
export const GIT_RUNNING_OPTIONS = /^(--ext-diff|--upload-pack(=|$)|--receive-pack(=|$)|--template(=|$)|--exec(=|$))/;
