import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


def run(*args):
    subprocess.run(args, check=True, timeout=120, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def query(*args):
    return subprocess.check_output(args, text=True, timeout=2, stderr=subprocess.DEVNULL)


def await_listener(port):
    def pid():
        return int(query("systemctl", "show", "--property=MainPID", "--value", "nebula.service"))

    expected = pid()
    deadline = time.monotonic() + 15
    while expected > 0 and time.monotonic() < deadline:
        listeners = query("ss", "-H", "-4", "-l", "-u", "-n", "-p", f"sport = :{port}")
        if pid() != expected:
            break
        if re.search(rf"\bpid={expected},", listeners):
            return
        time.sleep(0.25)
    raise RuntimeError("Nebula did not retain its UDP listener")


def activate(root, dest):
    next_link = root / ".current-next"
    next_link.unlink(missing_ok=True)
    next_link.symlink_to(dest)
    next_link.replace(root / "current")


def main():
    run("cloud-init", "status", "--wait")
    root = Path("/etc/nebula")
    root.chmod(0o755)
    current = root / "current"
    old = current.resolve(strict=True) if current.is_symlink() else None
    bundle = Path(tempfile.mkdtemp(prefix="identity-", dir=root))
    switched = False
    try:
        data = json.load(sys.stdin)
        for name in ("ca.crt", "host.crt", "host.key", "config.yml"):
            target = bundle / name
            target.write_text(data[name], encoding="utf-8")
            target.chmod(0o600 if name == "host.key" else 0o644)
        config = data["config.yml"].replace("/etc/nebula/current/", f"{bundle}/")
        config = config.replace("/run/credentials/nebula.service/host.key", f"{bundle}/host.key")
        validation = bundle / "validate.yml"
        validation.write_text(config, encoding="utf-8")
        run("/usr/local/bin/nebula", "-test", "-config", str(validation))
        validation.unlink()
        bundle.chmod(0o755)
        activate(root, bundle)
        switched = True
        run("systemctl", "restart", "nebula.service")
        await_listener(int(sys.argv[1]))
        run("systemctl", "enable", "nebula.service")
    except Exception:
        if switched:
            if old is not None:
                activate(root, old)
                run("systemctl", "restart", "nebula.service")
            else:
                current.unlink()
                run("systemctl", "disable", "--now", "nebula.service")
        shutil.rmtree(bundle)
        raise
    if old is not None:
        shutil.rmtree(old)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Nebula identity installation failed")
