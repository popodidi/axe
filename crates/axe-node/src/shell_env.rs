//! Shell startup wrappers that keep the node's priority `PATH` directories
//! (its app bundle's `Contents/Resources/bin` and its managed harness CLI
//! `bin` folder) first even when a child process spawns `zsh` or `bash`.
//!
//! `zsh` unconditionally sources `${ZDOTDIR:-$HOME}/.zshenv` for every
//! invocation, including non-interactive, non-login subshells (`zsh -c ...`).
//! Standard `rustup` installs write `. "$HOME/.cargo/env"` to `~/.zshenv`,
//! which prepends `$HOME/.cargo/bin` to `PATH` and can shadow the node's own
//! `axe` binary with an older install.
//!
//! Pointing `ZDOTDIR` at a node-managed wrapper directory (and wrapping
//! `BASH_ENV` when already set) preserves the user's own startup files and
//! `PATH` entries (cargo, homebrew, nvm, etc.) while keeping the node's
//! priority bin directories ahead of them—for both isolated runtime homes and
//! runtimes that share the user's real `HOME`, without modifying the user's
//! real dotfiles.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

const ZSH_PREPEND_FILES: [&str; 4] = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];

/// Renders a zsh startup wrapper that forwards to the user's own `file`
/// (from `_AXE_ORIG_ZDOTDIR` or `$HOME`) and then moves every directory in
/// `_AXE_PATH_PREFIX` back to the front of `path`, deduplicated.
fn zsh_wrapper(file: &str) -> String {
    format!(
        r#"# Managed by axe node: keep the node's bin directories first on PATH after
# user startup files run.
_axe_saved_zdotdir="${{ZDOTDIR-}}"
if [[ -n "${{_AXE_ORIG_ZDOTDIR-}}" ]]; then
  ZDOTDIR="$_AXE_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
_axe_user_dir="${{ZDOTDIR:-$HOME}}"
if [[ -n "$_axe_user_dir" && "$_axe_user_dir" != "$_axe_saved_zdotdir" && -r "$_axe_user_dir/{file}" ]]; then
  source "$_axe_user_dir/{file}"
fi
if [[ -n "${{ZDOTDIR-}}" && "$ZDOTDIR" != "$_axe_saved_zdotdir" ]]; then
  export _AXE_ORIG_ZDOTDIR="$ZDOTDIR"
fi
if [[ -n "$_axe_saved_zdotdir" ]]; then
  export ZDOTDIR="$_axe_saved_zdotdir"
fi
unset _axe_saved_zdotdir _axe_user_dir
if [[ -n "${{_AXE_PATH_PREFIX-}}" ]]; then
  () {{
    emulate -L zsh
    local -a _dirs _new
    local _d
    _dirs=("${{(@s.:.)_AXE_PATH_PREFIX}}")
    for _d in "${{_dirs[@]}}"; do
      if [[ -n "$_d" ]] && (( ${{_new[(Ie)$_d]}} == 0 )); then
        _new+=("$_d")
      fi
    done
    for _d in "${{path[@]}}"; do
      if [[ -n "$_d" ]] && (( ${{_new[(Ie)$_d]}} == 0 )); then
        _new+=("$_d")
      fi
    done
    path=("${{_new[@]}}")
  }}
fi
"#
    )
}

const ZSH_LOGOUT_WRAPPER: &str = r#"# Managed by axe node: forward to the user's .zlogout.
_axe_saved_zdotdir="${ZDOTDIR-}"
if [[ -n "${_AXE_ORIG_ZDOTDIR-}" ]]; then
  ZDOTDIR="$_AXE_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
_axe_user_dir="${ZDOTDIR:-$HOME}"
if [[ -n "$_axe_user_dir" && "$_axe_user_dir" != "$_axe_saved_zdotdir" && -r "$_axe_user_dir/.zlogout" ]]; then
  source "$_axe_user_dir/.zlogout"
fi
if [[ -n "$_axe_saved_zdotdir" ]]; then
  export ZDOTDIR="$_axe_saved_zdotdir"
fi
unset _axe_saved_zdotdir _axe_user_dir
"#;

const BASH_ENV_WRAPPER: &str = r#"# Managed by axe node: keep the node's bin directories first on PATH after
# BASH_ENV runs.
_axe_saved_bash_env="${BASH_ENV-}"
if [ -n "${_AXE_ORIG_BASH_ENV-}" ]; then
  BASH_ENV="$_AXE_ORIG_BASH_ENV"
else
  unset BASH_ENV
fi
if [ -n "${BASH_ENV-}" ] && [ "$BASH_ENV" != "$_axe_saved_bash_env" ] && [ -r "$BASH_ENV" ]; then
  . "$BASH_ENV"
fi
if [ -n "${BASH_ENV-}" ] && [ "$BASH_ENV" != "$_axe_saved_bash_env" ]; then
  export _AXE_ORIG_BASH_ENV="$BASH_ENV"
fi
if [ -n "$_axe_saved_bash_env" ]; then
  export BASH_ENV="$_axe_saved_bash_env"
fi
unset _axe_saved_bash_env
if [ -n "${_AXE_PATH_PREFIX-}" ]; then
  _axe_prepend_path() {
    local -a _dirs
    local _d _new=""
    IFS=: read -r -a _dirs <<< "${_AXE_PATH_PREFIX}:${PATH-}"
    for _d in "${_dirs[@]}"; do
      if [ -n "$_d" ]; then
        case ":$_new:" in
          *":$_d:"*) ;;
          *) _new="${_new:+$_new:}$_d" ;;
        esac
      fi
    done
    PATH="$_new"
  }
  _axe_prepend_path
  unset -f _axe_prepend_path
fi
"#;

fn write_if_changed(path: &Path, content: &str) -> Result<()> {
    if std::fs::read_to_string(path).ok().as_deref() == Some(content) {
        return Ok(());
    }
    let parent = path
        .parent()
        .with_context(|| format!("wrapper path has no parent: {}", path.display()))?;
    std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let tmp = parent.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::write(&tmp, content).with_context(|| format!("write {}", tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e).with_context(|| format!("rename {} -> {}", tmp.display(), path.display()));
    }
    Ok(())
}

/// Writes the node's shell wrappers under `base_dir` (e.g. `<cli_dir>/shell`)
/// and updates this process's environment (at node startup, before any thread
/// starts) so `zsh` subshells (and `bash` when `BASH_ENV` is set) keep
/// `prefix` directories first on `PATH`.
pub fn install(base_dir: &Path, prefix: &[PathBuf]) -> Result<()> {
    if prefix.is_empty() {
        return Ok(());
    }
    let joined = std::env::join_paths(prefix).context("join shell PATH prefix")?;
    let zdotdir = base_dir.join("zsh");
    for file in ZSH_PREPEND_FILES {
        write_if_changed(&zdotdir.join(file), &zsh_wrapper(file))?;
    }
    write_if_changed(&zdotdir.join(".zlogout"), ZSH_LOGOUT_WRAPPER)?;

    let bash_env_file = base_dir.join("bash_env.sh");
    let cur_bash_env = std::env::var_os("BASH_ENV").filter(|v| !v.is_empty());
    if cur_bash_env.is_some() {
        write_if_changed(&bash_env_file, BASH_ENV_WRAPPER)?;
    }

    std::env::set_var("_AXE_PATH_PREFIX", &joined);

    let cur_zdotdir = std::env::var_os("ZDOTDIR").filter(|v| !v.is_empty());
    let prev_axe_zdotdir = std::env::var_os("_AXE_ZDOTDIR").filter(|v| !v.is_empty());
    match cur_zdotdir {
        Some(cur)
            if Path::new(&cur) != zdotdir.as_path()
                && prev_axe_zdotdir.as_deref() != Some(cur.as_os_str()) =>
        {
            std::env::set_var("_AXE_ORIG_ZDOTDIR", &cur);
        }
        None => {
            std::env::remove_var("_AXE_ORIG_ZDOTDIR");
        }
        _ => {}
    }
    std::env::set_var("_AXE_ZDOTDIR", &zdotdir);
    std::env::set_var("ZDOTDIR", &zdotdir);

    if let Some(cur) = cur_bash_env {
        let prev_axe_bash_env = std::env::var_os("_AXE_BASH_ENV").filter(|v| !v.is_empty());
        if Path::new(&cur) != bash_env_file.as_path()
            && prev_axe_bash_env.as_deref() != Some(cur.as_os_str())
        {
            std::env::set_var("_AXE_ORIG_BASH_ENV", &cur);
        }
        std::env::set_var("_AXE_BASH_ENV", &bash_env_file);
        std::env::set_var("BASH_ENV", &bash_env_file);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn wrappers_are_written_idempotently() {
        let tmp = tempfile::tempdir().unwrap();
        let zdotdir = tmp.path().join("zsh");
        for file in ZSH_PREPEND_FILES {
            write_if_changed(&zdotdir.join(file), &zsh_wrapper(file)).unwrap();
            write_if_changed(&zdotdir.join(file), &zsh_wrapper(file)).unwrap();
            let content = std::fs::read_to_string(zdotdir.join(file)).unwrap();
            assert!(content.contains(file));
            assert!(content.contains("_AXE_PATH_PREFIX"));
        }
        write_if_changed(&zdotdir.join(".zlogout"), ZSH_LOGOUT_WRAPPER).unwrap();
        assert!(zdotdir.join(".zlogout").is_file());
    }

    #[test]
    fn bash_env_wrapper_keeps_prefix_first_with_spaces() {
        let Some(bash) = ["/bin/bash", "/usr/bin/bash"]
            .into_iter()
            .find(|p| Path::new(p).is_file())
        else {
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let app_bin = tmp.path().join("Axe Edge.app/Contents/Resources/bin");
        let cargo_bin = tmp.path().join("fake-cargo-bin");
        std::fs::create_dir_all(&app_bin).unwrap();
        std::fs::create_dir_all(&cargo_bin).unwrap();

        let wrapper = tmp.path().join("shell/bash_env.sh");
        write_if_changed(&wrapper, BASH_ENV_WRAPPER).unwrap();

        let user_bash_env = tmp.path().join("user_bash_env.sh");
        std::fs::write(
            &user_bash_env,
            format!(
                "export PATH=\"{}:$PATH\"\nexport USER_ENV_RAN=1\n",
                cargo_bin.display()
            ),
        )
        .unwrap();

        let prefix = std::env::join_paths([&app_bin]).unwrap();
        let init_path = format!("{}:/usr/bin:/bin", app_bin.display());
        let out = Command::new(bash)
            .args([
                "-c",
                "bash -c 'printf \"%s\\n%s\\n\" \"$PATH\" \"$USER_ENV_RAN\"'",
            ])
            .env("PATH", &init_path)
            .env("BASH_ENV", &wrapper)
            .env("_AXE_BASH_ENV", &wrapper)
            .env("_AXE_ORIG_BASH_ENV", &user_bash_env)
            .env("_AXE_PATH_PREFIX", &prefix)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut lines = stdout.lines();
        let resulting_path = lines.next().unwrap_or("");
        let ran = lines.next().unwrap_or("");
        assert_eq!(ran, "1");
        let dirs: Vec<PathBuf> = std::env::split_paths(resulting_path).collect();
        assert_eq!(dirs[0], app_bin, "PATH={resulting_path}");
        assert!(dirs.contains(&cargo_bin), "PATH={resulting_path}");
        assert_eq!(
            dirs.iter().filter(|d| **d == app_bin).count(),
            1,
            "PATH={resulting_path}"
        );
    }
}
