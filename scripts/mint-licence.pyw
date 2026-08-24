"""JaiShreeRam licence generator - double-click this file to open it.

Saved as .pyw so Windows runs it with pythonw.exe and no console window appears.

Type the customer's email, press Mint, wait about a minute, copy the key out.
Underneath it drives the GitHub Action that calls the licence Worker, so a key
minted here is identical to one minted from the Actions tab.

Needs: the GitHub CLI, signed in once with  gh auth login.
"""

import queue
import shutil
import subprocess
import threading
import time
import tkinter as tk
from pathlib import Path
from tempfile import TemporaryDirectory
from tkinter import ttk

REPO = "mahi80/jsishreeRam"
WORKFLOW = "mint-license.yml"
TIMEOUT_S = 300

# Keeps every child process windowless - without this each gh call flashes a
# console, which is the whole reason this is a .pyw.
_NO_WINDOW = {}
if hasattr(subprocess, "CREATE_NO_WINDOW"):
    _NO_WINDOW["creationflags"] = subprocess.CREATE_NO_WINDOW


class MintError(Exception):
    """Something went wrong that the user needs to read."""


def _gh(*args, timeout=120):
    """Run gh and return stdout, raising MintError with stderr on failure."""
    exe = shutil.which("gh")
    if not exe:
        raise MintError("GitHub CLI not found.\nInstall it from https://cli.github.com")
    try:
        p = subprocess.run(
            [exe, *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            **_NO_WINDOW,
        )
    except subprocess.TimeoutExpired:
        raise MintError(f"gh {' '.join(args[:2])} timed out.") from None
    if p.returncode != 0:
        raise MintError((p.stderr or p.stdout or "gh failed").strip()[:600])
    return p.stdout


def _run_ids():
    out = _gh(
        "run", "list", "--repo", REPO, "--workflow=" + WORKFLOW,
        "--limit", "20", "--json", "databaseId", "-q", ".[].databaseId",
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


def mint(note, plan="standard", exp_days=365, machine_id="", progress=lambda s: None):
    """Mint one licence key and return (key, run_id). Blocking; call off the UI thread."""
    if not note.strip():
        raise MintError("Enter the customer's name or email first.")

    progress("Checking GitHub sign-in...")
    _gh("auth", "status")

    # Dispatching does not return a run id, so the new run has to be spotted by
    # diffing the run list either side of the dispatch.
    before = set(_run_ids())

    progress("Requesting a key...")
    _gh(
        "workflow", "run", WORKFLOW, "--repo", REPO,
        "-f", f"note={note}",
        "-f", f"plan={plan}",
        "-f", f"expDays={exp_days}",
        "-f", f"machineId={machine_id}",
    )

    progress("Waiting for GitHub to start the job...")
    run_id = None
    deadline = time.monotonic() + TIMEOUT_S
    while time.monotonic() < deadline:
        time.sleep(3)
        fresh = [r for r in _run_ids() if r not in before]
        if fresh:
            run_id = fresh[0]
            break
    if not run_id:
        raise MintError("The job never appeared. Check the Actions tab on GitHub.")

    progress("Minting (this takes about a minute)...")
    try:
        _gh("run", "watch", run_id, "--repo", REPO, "--exit-status", "--interval", "5",
            timeout=TIMEOUT_S)
    except MintError:
        raise MintError(
            f"The mint job failed.\nhttps://github.com/{REPO}/actions/runs/{run_id}"
        ) from None

    progress("Collecting the key...")
    # Into a temp dir that is deleted straight after - a licence key is a
    # credential and should not be left lying in Downloads or the repo.
    with TemporaryDirectory(prefix="mint-") as tmp:
        _gh("run", "download", run_id, "--repo", REPO, "-n", "licence-key", "--dir", tmp)
        f = Path(tmp) / "licence-key.txt"
        if not f.is_file():
            raise MintError("The key artifact was empty.")
        key = f.read_text(encoding="utf-8").strip()
    if not key:
        raise MintError("The key artifact was empty.")
    return key, run_id


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("JaiShreeRam - licence generator")
        self.resizable(False, False)
        self.q = queue.Queue()

        pad = {"padx": 12, "pady": 6}
        frm = ttk.Frame(self, padding=16)
        frm.grid(sticky="nsew")

        ttk.Label(frm, text="Generate a licence key", font=("Segoe UI", 13, "bold")).grid(
            row=0, column=0, columnspan=2, sticky="w", pady=(0, 12)
        )

        ttk.Label(frm, text="Customer *").grid(row=1, column=0, sticky="w", **pad)
        self.note = ttk.Entry(frm, width=38)
        self.note.grid(row=1, column=1, sticky="we", **pad)
        self.note.focus()

        ttk.Label(frm, text="Plan").grid(row=2, column=0, sticky="w", **pad)
        self.plan = ttk.Entry(frm, width=38)
        self.plan.insert(0, "standard")
        self.plan.grid(row=2, column=1, sticky="we", **pad)

        ttk.Label(frm, text="Days").grid(row=3, column=0, sticky="w", **pad)
        self.days = ttk.Entry(frm, width=38)
        self.days.insert(0, "365")
        self.days.grid(row=3, column=1, sticky="we", **pad)
        ttk.Label(
            frm, text="counted from the customer's first activation, not from now.  0 = never expires",
            foreground="#666",
        ).grid(row=4, column=1, sticky="w", padx=12)

        ttk.Label(frm, text="Machine ID").grid(row=5, column=0, sticky="w", **pad)
        self.machine = ttk.Entry(frm, width=38)
        self.machine.grid(row=5, column=1, sticky="we", **pad)
        ttk.Label(
            frm, text="leave blank - the key locks to the first machine that activates it",
            foreground="#666",
        ).grid(row=6, column=1, sticky="w", padx=12)

        self.btn = ttk.Button(frm, text="Mint licence", command=self.on_mint)
        self.btn.grid(row=7, column=0, columnspan=2, pady=(16, 6))

        self.status = ttk.Label(frm, text="", foreground="#444")
        self.status.grid(row=8, column=0, columnspan=2, sticky="w", padx=12)

        ttk.Separator(frm, orient="horizontal").grid(
            row=9, column=0, columnspan=2, sticky="we", pady=12
        )

        ttk.Label(frm, text="Key").grid(row=10, column=0, sticky="w", **pad)
        self.key_var = tk.StringVar()
        self.key = ttk.Entry(
            frm, textvariable=self.key_var, width=38, state="readonly",
            font=("Consolas", 11),
        )
        self.key.grid(row=10, column=1, sticky="we", **pad)

        self.copy_btn = ttk.Button(frm, text="Copy", command=self.on_copy, state="disabled")
        self.copy_btn.grid(row=11, column=1, sticky="e", padx=12)

        self.after(120, self.drain)

    def set_status(self, text, colour="#444"):
        self.status.configure(text=text, foreground=colour)

    def on_mint(self):
        self.btn.configure(state="disabled")
        self.copy_btn.configure(state="disabled")
        self.key_var.set("")
        self.set_status("Starting...")
        args = (
            self.note.get().strip(),
            self.plan.get().strip() or "standard",
            self.days.get().strip() or "365",
            self.machine.get().strip(),
        )
        threading.Thread(target=self.work, args=args, daemon=True).start()

    def work(self, note, plan, days, machine):
        try:
            try:
                days_i = int(days)
            except ValueError:
                raise MintError("Days must be a whole number (365, or 0 for never).") from None
            key, run_id = mint(note, plan, days_i, machine, progress=lambda s: self.q.put(("status", s)))
            self.q.put(("done", (key, run_id)))
        except MintError as e:
            self.q.put(("error", str(e)))
        except Exception as e:  # noqa: BLE001 - anything else still has to reach the user
            self.q.put(("error", f"{type(e).__name__}: {e}"))

    def drain(self):
        """Marshal worker-thread messages onto the UI thread. Tk is not thread-safe."""
        try:
            while True:
                kind, payload = self.q.get_nowait()
                if kind == "status":
                    self.set_status(payload)
                elif kind == "done":
                    key, _run = payload
                    self.key_var.set(key)
                    self.set_status("Done - send this key to the customer.", "#0a7a3d")
                    self.btn.configure(state="normal")
                    self.copy_btn.configure(state="normal")
                    self.on_copy()
                elif kind == "error":
                    self.set_status(payload, "#b3261e")
                    self.btn.configure(state="normal")
        except queue.Empty:
            pass
        self.after(120, self.drain)

    def on_copy(self):
        if not self.key_var.get():
            return
        self.clipboard_clear()
        self.clipboard_append(self.key_var.get())
        self.set_status("Key copied to the clipboard.", "#0a7a3d")


if __name__ == "__main__":
    App().mainloop()
