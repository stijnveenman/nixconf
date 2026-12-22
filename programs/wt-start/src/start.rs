use crate::args::{normalize_branch, Options, Res};
use crate::pi::generate_branch_name;
use serde_json::Value;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use std::{env, fs, thread};

struct Out {
    ok: bool,
    stdout: String,
    stderr: String,
}

fn run(cmd: &str, args: &[&str], pass_stderr: bool) -> Res<Out> {
    let output = Command::new(cmd)
        .args(args)
        .stdin(Stdio::null())
        .stderr(if pass_stderr { Stdio::inherit() } else { Stdio::piped() })
        .output()
        .map_err(|e| format!("cannot run {cmd}: {e}"))?;
    Ok(Out {
        ok: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

/// The user's login shell from the account database, not `$SHELL`, which depends on
/// whatever launched us (e.g. macOS bash 3.2 inside a herdr popup).
fn user_shell() -> String {
    let user = env::var("USER").unwrap_or_default();
    let lookup = |cmd: &str, args: &[&str], parse: fn(&str) -> Option<String>| {
        Command::new(cmd)
            .args(args)
            .output()
            .ok()
            .and_then(|o| parse(&String::from_utf8_lossy(&o.stdout)))
    };
    let found = if cfg!(target_os = "macos") {
        lookup("dscl", &[".", "-read", &format!("/Users/{user}"), "UserShell"], |s| {
            s.split_whitespace().nth(1).map(String::from)
        })
    } else {
        lookup("getent", &["passwd", &user], |s| s.trim().rsplit(':').next().map(String::from))
    };
    found
        .filter(|s| !s.is_empty() && std::path::Path::new(s).exists())
        .or_else(|| env::var("SHELL").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "/bin/sh".into())
}

/// Runs `wt` through the user's interactive shell in the current (selected)
/// directory, so it sees the same environment as a normal shell (profile and rc files:
/// nix, direnv, git-crypt for git clean/smudge filters, ...). Rc files may print noise,
/// so wt's stdout goes to a temp file instead of through the shell's stdout.
fn wt_in_shell(args: &[&str]) -> Res<String> {
    let shell = user_shell();
    let dir = env::current_dir().map_err(|e| e.to_string())?;
    let out_file = env::temp_dir().join(format!("wt-start-{}.json", std::process::id()));
    let status = Command::new(&shell)
        .args(["-i", "-c", "exec wt \"$@\" >\"$WT_START_OUT\"", "wt"])
        .args(args)
        .current_dir(&dir)
        .env("WT_START_OUT", &out_file)
        .env("BASH_SILENCE_DEPRECATION_WARNING", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| format!("cannot run {shell}: {e}"));
    let text = fs::read_to_string(&out_file).unwrap_or_default();
    let _ = fs::remove_file(&out_file);
    if !status?.success() {
        return Err(format!("wt {} failed", args.iter().take(2).copied().collect::<Vec<_>>().join(" ")));
    }
    Ok(text)
}

fn ok(cmd: &str, args: &[&str], pass_stderr: bool) -> Res<String> {
    let r = run(cmd, args, pass_stderr)?;
    if !r.ok {
        eprint!("{}", r.stderr);
        return Err(format!("{cmd} {} failed", args.iter().take(2).copied().collect::<Vec<_>>().join(" ")));
    }
    Ok(r.stdout)
}

/// Returns the non-empty string found at `path` in the JSON text.
fn need(text: &str, what: &str, path: &[&str]) -> Res<String> {
    let mut v: Option<Value> = serde_json::from_str(text).ok();
    for key in path {
        v = v.and_then(|v| match key.parse::<usize>() {
            Ok(i) if v.is_array() => v.get(i).cloned(),
            _ => v.get(*key).cloned(),
        });
    }
    match v {
        Some(Value::String(s)) if !s.is_empty() => Ok(s),
        _ => Err(format!("missing {what}")),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mux {
    Herdr,
    Rex,
}

fn env_non_empty(name: &str) -> bool {
    env::var_os(name).is_some_and(|v| !v.is_empty())
}

fn detect_mux() -> Res<Mux> {
    match env::var("TERM_PROGRAM").ok().as_deref() {
        Some("rex") => return Ok(Mux::Rex),
        Some("herdr") => return Ok(Mux::Herdr),
        _ => {}
    }
    if env_non_empty("REX_BLOCK") || env_non_empty("REX_SESSION") {
        return Ok(Mux::Rex);
    }
    if ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_ACTIVE_PANE_ID", "HERDR_WORKSPACE_ID", "HERDR_SOCKET_PATH"]
        .iter()
        .any(|k| env_non_empty(k))
    {
        return Ok(Mux::Herdr);
    }
    Err("cannot detect terminal multiplexer: neither Herdr nor Rex environment is set".into())
}

fn info(message: &str) {
    eprintln!("{message}");
}

pub fn start(mut o: Options) -> Res<()> {
    let mut prompt_file = o.prompt_file.take();
    if let Some(dir) = &o.working_dir {
        if !dir.is_dir() {
            return Err(format!("working directory does not exist: {}", dir.display()));
        }
        // Resolve a relative prompt file before changing directory.
        if let Some(file) = &prompt_file {
            prompt_file = Some(env::current_dir().map_err(|e| e.to_string())?.join(file));
        }
        env::set_current_dir(dir).map_err(|e| e.to_string())?;
    }
    let mut prompt = o.prompt.take().unwrap_or_default();
    if o.fix {
        let fix = "fix the pr's failed ci checks, push to the upstream, and disable auto-merge if enabled";
        // --prompt adds steering after the fixed instructions.
        prompt = if prompt.is_empty() { fix.into() } else { format!("{fix}\n\n{prompt}") };
    }
    let mut branch = match o.pr {
        Some(pr) => {
            let pr = pr.to_string();
            let r = run("gh", &["pr", "view", &pr, "--json", "headRefName", "--jq", ".headRefName"], false)?;
            if !r.ok {
                return Err(format!("cannot look up PR #{pr}"));
            }
            let branch = r.stdout.trim().to_string();
            if branch.is_empty() {
                return Err(format!("PR #{pr} has no head branch"));
            }
            branch
        }
        None => o.branch.as_deref().map(normalize_branch).unwrap_or_default(),
    };
    if let Some(file) = &prompt_file {
        prompt = fs::read_to_string(file)
            .map_err(|_| format!("cannot read prompt file: {}", file.display()))?;
        if prompt.is_empty() {
            return Err(format!("prompt file is empty: {}", file.display()));
        }
    }
    if branch.is_empty() && o.auto_branch {
        if prompt.is_empty() {
            return Err("an automatic branch name needs a prompt".into());
        }
        let name = generate_branch_name(&prompt)?;
        // Never reuse an existing branch: wt would switch to it instead of creating one.
        let exists = |b: &str| run("git", &["show-ref", "--verify", "--quiet", &format!("refs/heads/{b}")], false).map(|r| r.ok);
        branch = name.clone();
        let mut n = 2;
        while exists(&branch)? {
            branch = format!("{name}-{n}");
            n += 1;
        }
        info(&format!("Using branch {branch}."));
    }
    ok("git", &["check-ref-format", "--branch", &branch], false)?;
    let mux = detect_mux()?;

    // Resolve repository identity from cwd before creating the worktree.
    let repo_root = match mux {
        Mux::Herdr => {
            let cwd = env::current_dir().map_err(|e| e.to_string())?;
            let listed = ok("herdr", &["worktree", "list", "--cwd", &cwd.to_string_lossy()], false)?;
            Some(need(&listed, "repo root", &["result", "source", "repo_root"])?)
        }
        Mux::Rex => None,
    };
    let repo_name = match mux {
        Mux::Herdr => None,
        Mux::Rex => Some(repo_name_from_git()?),
    };

    let mut args: Vec<String> = ["switch", "--no-cd", "--format=json"].map(String::from).into();
    let target;
    if let Some(pr) = o.pr {
        // Worktrunk fetches the PR head (including forks) via the pr: shortcut.
        target = format!("pr:{pr}");
    } else {
        target = branch.clone();
        let exists = run("git", &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")], false)?;
        if !exists.ok {
            args.push("--create".into());
        }
    }
    // Worktrunk resolves and validates bases, including shortcuts such as pr:123.
    if let Some(base) = &o.base {
        args.push("--base".into());
        args.push(base.clone());
    }
    args.push(target);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let checkout = need(&wt_in_shell(&refs)?, "worktree path", &["path"])?;

    match mux {
        Mux::Herdr => start_herdr(&o, repo_root.as_deref().unwrap(), &branch, &checkout, &prompt),
        Mux::Rex => start_rex(&o, repo_name.as_deref().unwrap(), &branch, &checkout, &prompt),
    }
}

fn start_herdr(o: &Options, repo_root: &str, branch: &str, checkout: &str, prompt: &str) -> Res<()> {
    // Opening via the primary checkout nests the workspace under the correct repo,
    // including when this command was invoked inside another linked worktree.
    let opened = ok(
        "herdr",
        &["worktree", "open", "--cwd", repo_root, "--path", checkout, "--label", branch, "--no-focus"],
        false,
    )?;
    let workspace = need(&opened, "workspace id", &["result", "workspace", "workspace_id"])?;
    let root_pane = need(&opened, "root pane", &["result", "root_pane", "pane_id"])?;

    // Always use a new pane: an existing workspace may have a busy root terminal.
    let split = ok(
        "herdr",
        &["pane", "split", &root_pane, "--direction", "right", "--cwd", checkout, "--no-focus"],
        false,
    )?;
    let pane = need(&split, "pane id", &["result", "pane", "pane_id"])?;
    let sanitized: String = pane.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let name: String = format!("pi-{sanitized}").to_lowercase().chars().take(32).collect();

    let mut start_args = vec!["agent", "start", &name, "--kind", "pi", "--pane", &pane, "--timeout", "60000"];
    let mut agent_flags: Vec<&str> = Vec::new();
    if let Some(model) = &o.model {
        agent_flags.extend(["--model", model]);
    }
    if let Some(effort) = &o.effort {
        agent_flags.extend(["--thinking", effort]);
    }
    if !agent_flags.is_empty() {
        start_args.push("--");
        start_args.extend(agent_flags);
    }
    // A new pane is busy while shell init runs (e.g. direnv evaluating a flake for
    // a fresh checkout). Herdr rejects the start before sending input, so retry.
    let deadline = Instant::now() + Duration::from_secs(300);
    let mut announced = false;
    loop {
        let r = run("herdr", &start_args, false)?;
        if r.ok {
            break;
        }
        let code = serde_json::from_str::<Value>(&r.stderr)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(String::from));
        if code.as_deref() != Some("agent_pane_busy") || Instant::now() >= deadline {
            eprintln!("{}", r.stderr);
            return Err(format!("could not start pi in pane {pane}"));
        }
        if !announced {
            info(&format!("Waiting for shell initialization in pane {pane} (e.g. direnv)."));
            announced = true;
        }
        thread::sleep(Duration::from_millis(500));
    }
    if o.focus {
        ok("herdr", &["agent", "focus", &name], false)?;
    }
    if !prompt.is_empty() {
        // Herdr can report Pi ready while its project-trust selector is still open.
        // Pi sets this title after its interactive UI and startup extensions initialize.
        let deadline = Instant::now() + Duration::from_secs(300);
        let mut announced = false;
        loop {
            let r = run("herdr", &["agent", "get", &name], false)?;
            if !r.ok {
                return Err(format!("cannot inspect {name}; prompt was not sent"));
            }
            let v: Value = serde_json::from_str(&r.stdout).unwrap_or(Value::Null);
            let agent = &v["result"]["agent"];
            if agent["terminal_title_stripped"].as_str().unwrap_or("").starts_with("π - ") {
                if agent["agent_status"].as_str() == Some("blocked") {
                    return Err(format!("{name} is blocked; prompt was not sent"));
                }
                break;
            }
            if !announced {
                info(&format!("Waiting for Pi startup in {name}; resolve any project-trust dialog there."));
                announced = true;
            }
            if Instant::now() >= deadline {
                return Err(format!("timed out waiting for {name}; prompt was not sent"));
            }
            thread::sleep(Duration::from_millis(250));
        }
        // Confirm the turn starts, but do not wait for the task to finish or retry a
        // stalled submission: Herdr cannot prove that a timed-out prompt was lost.
        let r = run(
            "herdr",
            &["agent", "prompt", &name, prompt, "--wait", "--until", "working", "--timeout", "15000"],
            false,
        )?;
        if !r.ok {
            return Err(format!(
                "could not confirm prompt delivery to {name}; it may already have been sent, so inspect the pane before retrying"
            ));
        }
    }
    println!("Started {name} in {checkout} (workspace {workspace}, pane {pane})");
    Ok(())
}

fn repo_name_from_git() -> Res<String> {
    let out = ok("git", &["rev-parse", "--path-format=absolute", "--git-common-dir"], false)?;
    let path = std::path::Path::new(out.trim());
    let repo_dir = if path.file_name().and_then(|n| n.to_str()) == Some(".git") {
        path.parent().unwrap_or(path)
    } else {
        path
    };
    let name = repo_dir
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.strip_suffix(".git").unwrap_or(s))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("cannot determine repository name from {}", path.display()))?;
    Ok(name.to_string())
}

fn rex_tab_label(branch: &str) -> &str {
    branch
        .split_once('/')
        .map(|(_, rest)| rest)
        .filter(|rest| !rest.is_empty())
        .unwrap_or(branch)
}

fn current_rex_session() -> Option<String> {
    let r = run("rex", &["session", "inspect", "--json"], false).ok()?;
    if !r.ok {
        return None;
    }
    need(&r.stdout, "session id", &["session_id"]).ok()
}

fn find_rex_session(label: &str) -> Res<Option<String>> {
    let listed = ok("rex", &["ls", "--json"], false)?;
    let v: Value = serde_json::from_str(&listed).unwrap_or(Value::Null);
    let found = v["sessions"]
        .as_array()
        .and_then(|sessions| sessions.iter().find(|s| s["label"].as_str() == Some(label)))
        .and_then(|s| s["session_id"].as_str())
        .filter(|id| !id.is_empty())
        .map(String::from);
    Ok(found)
}

fn rex_window_block(session: &str, label: &str) -> Res<Option<String>> {
    let inspected = ok("rex", &["session", "inspect", session, "--json"], false)?;
    let v: Value = serde_json::from_str(&inspected).unwrap_or(Value::Null);
    let block = v["windows"]
        .as_array()
        .and_then(|ws| ws.iter().find(|w| w["label"].as_str() == Some(label)))
        .and_then(|w| w["focused_block_id"].as_str())
        .filter(|b| !b.is_empty())
        .map(String::from);
    Ok(block)
}

fn start_rex(o: &Options, repo_name: &str, branch: &str, checkout: &str, prompt: &str) -> Res<()> {
    let tab_label = rex_tab_label(branch);
    let mut cmd: Vec<&str> = vec!["--", "direnv", "exec", ".", "pi"];
    if let Some(model) = &o.model {
        cmd.extend(["--model", model]);
    }
    if let Some(effort) = &o.effort {
        cmd.extend(["--thinking", effort]);
    }
    if !prompt.is_empty() {
        cmd.extend(["--", prompt]);
    }

    let (session, block) = if let Some(session) = find_rex_session(repo_name)? {
        if let Some(anchor) = rex_window_block(&session, tab_label)? {
            let mut args = vec![
                "split",
                "-s",
                &session,
                "-b",
                &anchor,
                "--split=right",
                "--cwd",
                checkout,
                "--focus=false",
                "--interactive",
                "--json",
            ];
            args.extend(&cmd);
            let split = ok("rex", &args, false)?;
            let block = need(&split, "block id", &["block_ids", "0"])?;
            (session, block)
        } else {
            let win = ok(
                "rex",
                &[
                    "window",
                    "new",
                    "-s",
                    &session,
                    tab_label,
                    "--cwd",
                    checkout,
                    "--focus=false",
                    "--json",
                ],
                false,
            )?;
            let root_block = need(&win, "root block", &["block_ids", "0"])?;
            let mut args = vec![
                "split",
                "-s",
                &session,
                "-b",
                &root_block,
                "--split=right",
                "--cwd",
                checkout,
                "--focus=false",
                "--interactive",
                "--json",
            ];
            args.extend(&cmd);
            let split = ok("rex", &args, false)?;
            let block = need(&split, "block id", &["block_ids", "0"])?;
            (session, block)
        }
    } else {
        let current = current_rex_session();
        let created = ok(
            "rex",
            &["new", repo_name, "--window", tab_label, "--cwd", checkout, "--json"],
            false,
        )?;
        let session = need(&created, "session id", &["session_id"])?;
        if let Some(current) = current.filter(|c| c != &session) {
            let r = run("rex", &["session", "move", &session, "--after", &current], false)?;
            if !r.ok {
                eprint!("{}", r.stderr);
                info(&format!("Could not move Rex session {session} after {current}."));
            }
        }
        let root_block = need(&created, "root block", &["initial_windows", "0", "block_ids", "0"])?;
        let mut args = vec![
            "split",
            "-s",
            &session,
            "-b",
            &root_block,
            "--split=right",
            "--cwd",
            checkout,
            "--focus=false",
            "--interactive",
            "--json",
        ];
        args.extend(&cmd);
        let split = ok("rex", &args, false)?;
        let block = need(&split, "block id", &["block_ids", "0"])?;
        (session, block)
    };

    if o.focus {
        ok("rex", &["focus", "-s", &session, &block], false)?;
        let select_arg = format!("session_id={session}");
        let r = run("rex", &["do", "session.select", &select_arg], false)?;
        if !r.ok {
            eprint!("{}", r.stderr);
            info(&format!("Could not switch Rex client to session {session}."));
        }
    }

    println!("Started pi in {checkout} (session {session}, block {block})");
    Ok(())
}
