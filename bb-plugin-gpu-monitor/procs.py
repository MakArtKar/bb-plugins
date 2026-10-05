# GPU Monitor: processes of the caller's Slurm jobs on this node, as trees per
# job step. Prints: PROC job step depth count pid age_s gpu_MiB descendants cwd cmd
import os, re, subprocess, time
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
gpu = {}
try:
    out = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
                         capture_output=True, text=True, timeout=20).stdout
    for line in out.splitlines():
        p, _, mem = line.partition(",")
        if p.strip().isdigit():
            gpu[int(p)] = gpu.get(int(p), 0) + int(float(mem.strip() or 0))
except Exception:
    pass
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
