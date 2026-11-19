# GPU Monitor: processes of the caller's Slurm jobs on this node, as trees per
# job step. Prints: PROC job step depth count pid age_s gpu_MiB descendants cwd cmd
# For the node board it also prints every GPU compute process on the GPUs this
# session sees, of any user: GPUAPP pid owner mine gpu_MiB job cmd, and then
# "GPUAPPS ok" when nvidia-smi listed them, or "GPUAPPS error <why>" (without
# "ok" the list is not trusted).
import os, pwd, re, subprocess, time
uid, me = os.getuid(), os.getpid()
hz = os.sysconf("SC_CLK_TCK")
uptime = float(open("/proc/uptime").read().split()[0])
def read(path, binary=False):
    try:
        with open(path, "rb" if binary else "r") as f:
            return f.read()
    except Exception:
        return None
def stat(pid):
    s = read(f"/proc/{pid}/stat") or ""
    try:
        rest = s[s.rindex(")") + 2:].split()
        return int(rest[1]), int(rest[19])
    except Exception:
        return None
# Our own ssh connection: the sshd-session process above this script. The
# monitor keeps that connection open (multiplexed), so everything under it is
# ours; the user's own ssh/tmux sessions come in over other connections.
ours, pid = None, me
while pid > 1:
    st = stat(pid)
    if not st:
        break
    if (read(f"/proc/{pid}/comm") or "").strip().startswith("sshd"):
        ours = pid
        break
    pid = st[0]
parents = {}
def under_ours(pid):
    seen = 0
    while pid > 1 and seen < 64:
        if pid == ours:
            return True
        if pid not in parents:
            st = stat(pid)
            parents[pid] = st[0] if st else 1
        pid, seen = parents[pid], seen + 1
    return False
# Every login runs Lmod's usage logger, which detaches from the session.
LMOD_LOGGER = re.compile(r"^mysql .*\blmod")
procs = {}
for d in os.listdir("/proc"):
    if not d.isdigit():
        continue
    pid = int(d)
    try:
        if os.stat(f"/proc/{pid}").st_uid != uid:
            continue
    except Exception:
        continue
    m = re.search(r"job_(\d+)/step_([^/\n]+)", read(f"/proc/{pid}/cgroup") or "")
    st = stat(pid)
    if not m or not st or pid == me or (ours is not None and under_ours(pid)):
        continue
    job, step = m.group(1), m.group(2)
    raw = read(f"/proc/{pid}/cmdline", True) or b""
    comm = (read(f"/proc/{pid}/comm") or "").strip()
    cmd = raw.replace(b"\0", b" ").decode("utf-8", "replace").strip() or f"[{comm}]"
    if step == "extern" and LMOD_LOGGER.search(cmd):
        continue
    try:
        cwd = os.readlink(f"/proc/{pid}/cwd")
    except Exception:
        cwd = "?"
    procs[pid] = dict(job=job, step=step, ppid=st[0], age=max(0, int(uptime - st[1] / hz)), comm=comm,
                      cmd=re.sub(r"\s+", " ", cmd)[:400], cwd=cwd, kids=[])
gpu, apps_error = {}, ""
try:
    # stdout/stderr pipes and universal_newlines: also valid on Python 3.6.
    res = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=20)
    for line in res.stdout.splitlines():
        p, _, mem = line.partition(",")
        if p.strip().isdigit():
            try:
                used = int(float(mem.strip() or 0))
            except ValueError:  # "[N/A]": the process is there, its memory is not reported
                used = 0
            gpu[int(p)] = gpu.get(int(p), 0) + used
    if res.returncode != 0:
        apps_error = "nvidia-smi exit code %d %s" % (res.returncode, " ".join((res.stderr or res.stdout).split())[:120])
except Exception as e:
    apps_error = "%s: %s" % (type(e).__name__, " ".join(str(e).split())[:120])
# A process that the node hides from us (hidepid) or that just exited has owner "?".
for pid in sorted(gpu):
    owner, mine, job, cmd = "?", 0, "-", ""
    try:
        owner_uid = os.stat(f"/proc/{pid}").st_uid
        mine = int(owner_uid == uid)
        try:
            owner = pwd.getpwuid(owner_uid).pw_name
        except Exception:
            owner = str(owner_uid)
        m = re.search(r"job_(\d+)", read(f"/proc/{pid}/cgroup") or "")
        job = m.group(1) if m else "-"
        raw = read(f"/proc/{pid}/cmdline", True) or b""
        cmd = re.sub(r"\s+", " ", raw.replace(b"\0", b" ").decode("utf-8", "replace")).strip()[:200]
    except Exception:
        pass
    print("GPUAPP", pid, owner, mine, gpu[pid], job, cmd, sep="\t")
print("GPUAPPS", "error" if apps_error else "ok", apps_error.strip(), sep="\t")
roots = []
for pid, p in procs.items():
    parent = procs.get(p["ppid"])
    if parent and parent["job"] == p["job"] and parent["step"] == p["step"]:
        parent["kids"].append(pid)
    else:
        roots.append(pid)
def total(pid):
    p = procs[pid]
    mem, n = gpu.get(pid, 0), 0
    for k in p["kids"]:
        km, kn = total(k)
        mem, n = mem + km, n + kn + 1
    p["gpu"], p["desc"] = mem, n
    return mem, n
for r in roots:
    total(r)
def expand(pids):
    # sshd session processes are plumbing: show what runs under them.
    out = []
    for pid in pids:
        if procs[pid]["comm"].startswith("sshd"):
            out.extend(expand(procs[pid]["kids"]))
        else:
            out.append(pid)
    return out
def clean(s):
    return s.replace("\t", " ").replace("\n", " ")
lines = 0
def emit(pids, depth, parent_cwd):
    global lines
    groups = {}
    for pid in sorted(expand(pids), key=lambda x: procs[x]["age"], reverse=True):
        groups.setdefault(procs[pid]["cmd"], []).append(pid)
    for cmd, members in groups.items():
        if lines >= 80:
            return
        first = procs[members[0]]
        mem = sum(procs[m]["gpu"] for m in members)
        desc = sum(procs[m]["desc"] for m in members)
        cwd = first["cwd"] if first["cwd"] != parent_cwd else ""
        print("PROC", first["job"], first["step"], depth, len(members), members[0], first["age"], mem, desc,
              clean(cwd), clean(cmd), sep="\t")
        lines += 1
        if depth < 3:
            emit([k for m in members for k in procs[m]["kids"]], depth + 1, first["cwd"])
order = lambda pid: (procs[pid]["job"], {"batch": "0", "extern": "1"}.get(procs[pid]["step"], "2" + procs[pid]["step"].zfill(4)))
by_step = {}
for r in sorted(roots, key=order):
    by_step.setdefault((procs[r]["job"], procs[r]["step"]), []).append(r)
for (job, step), rs in by_step.items():
    emit(rs, 0, None)
