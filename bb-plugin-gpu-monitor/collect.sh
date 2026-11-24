#!/usr/bin/env bash
# GPU Monitor collector. The plugin pipes this file to `ssh <host> bash -s`.
# It prints one tab-separated record per line, so the local parser stays
# simple and no agent tokens are spent:
#   MODE  cluster|machine
#   JOB   id state name partition nodes nodelist elapsed limit left start end reason gres command workdir
#   GPU   jobid node index name util% mem_used_MiB mem_total_MiB
#   NODES jobid node1 node2 ...   (running jobs; GPUs are read per node)
#   ERR   jobid message
# jobid is "-" for GPUs read directly on a machine.
set -u
export LC_ALL=C
QUERY="index,name,utilization.gpu,memory.used,memory.total"

gpu_lines() { # $1 = jobid label; reads nvidia-smi CSV on stdin
  local node
  node=$(hostname -s)
  while IFS=, read -r idx name util used total; do
    printf 'GPU\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$node" \
      "${idx// /}" "$(echo "$name" | sed 's/^ *//')" "${util// /}" "${used// /}" "${total// /}"
  done
}

if command -v squeue >/dev/null 2>&1; then
  echo "MODE	cluster"
  # A hung slurmctld makes squeue wait without end; report it before the
  # plugin's 90 s ssh timeout hides the cause. TZ=UTC: Slurm prints times
  # without a zone, in the zone of its process; the plugin reads them as UTC.
  jobs=$(TZ=UTC timeout 40 squeue --me -h -o "%i|%T|%j|%P|%D|%N|%M|%l|%L|%S|%e|%r|%b|%o|%Z" 2>&1); rc=$?
  if [ "$rc" = 124 ]; then
    # sacct asks slurmdbd, which often still answers: list the jobs from it
    # so the node GPUs can still be read. Same fields as the squeue format.
    jobs=$(TZ=UTC timeout 20 sacct -X -n -P -s R,PD -o JobID,State,JobName,Partition,NNodes,NodeList,Elapsed,Timelimit,Start,End,Reason,AllocTRES,WorkDir 2>/dev/null |
      awk -F'|' -v OFS='|' '{
        if ($6 == "None assigned") $6 = ""
        g = ""; if (match($12, /gres\/gpu=[0-9]+/)) { n = substr($12, RSTART + 9, RLENGTH - 9); g = "gres/gpu:" (($5 > 0) ? int(n / $5) : n) }
        print $1, $2, $3, $4, $5, $6, $7, $8, "", $9, $10, $11, g, "", $13 }')
    if [ -z "$jobs" ]; then
      echo "ERR	-	squeue: no answer from the Slurm controller in 40 s (slurmctld is down or overloaded)"; exit 0
    fi
    echo "ERR	-	squeue: no answer from the Slurm controller in 40 s (slurmctld is down or overloaded) — jobs listed from sacct"
  elif [ "$rc" != 0 ]; then
    echo "ERR	-	squeue: $jobs"; exit 0
  fi
  [ -z "$jobs" ] && exit 0
  echo "$jobs" | tr '|' '\t' | sed 's/^/JOB\t/'
  # Node GPUs are read by the plugin over `ssh -J <login> <node>`: that
  # session is adopted into the job's extern step and sees every job GPU.
  # (`srun --overlap` steps get one GPU fewer on ZIH clusters.)
  echo "$jobs" | while IFS='|' read -r id state _ _ _ nodelist _; do
    [ "$state" = "RUNNING" ] || continue
    printf 'NODES\t%s\t%s\n' "$id" "$(scontrol show hostnames "$nodelist" 2>/dev/null | tr '\n' ' ')"
  done
elif command -v nvidia-smi >/dev/null 2>&1; then
  echo "MODE	machine"
  nvidia-smi --query-gpu="$QUERY" --format=csv,noheader,nounits 2>&1 | gpu_lines -
else
  echo "MODE	machine"
  echo "ERR	-	neither squeue nor nvidia-smi found"
fi
