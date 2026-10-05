#!/usr/bin/env bash
# ML Watch probe. The plugin pipes this file to `ssh <host> bash -s` (or local
# bash) after a MLW_RUNS heredoc with one line per run:
#   <run-id> TAB <slurm-job-id|-> TAB <pid|-> TAB <log-path|->
# It prints one tab-separated record per line; the plugin parses them:
#   SLURM  id state exitcode reason nodes elapsed limit   (nodes space-separated)
#   PID    id alive|dead
#   LOG    id age_seconds
#   SIZE   id bytes
#   EXIT   id code offset     (last MLWATCH_EXIT=<code> in the log, byte offset)
#   WANDB  id url             (last wandb run URL in the log)
#   ERROR  id offset line     (last error-looking line, byte offset)
#   TAIL   id line            (last non-empty line)
#   GPU    id node index name util mem_used_MiB mem_total_MiB
#   ERR    id message
set -u
export LC_ALL=C
TAB=$(printf '\t')
NOW=$(date +%s)
NODE=$(hostname -s 2>/dev/null || hostname)
ERROR_RE='(^|[[:space:]])[A-Za-z_.]*(Error|Exception)(:|$)|CUDA out of memory|OutOfMemory|oom[-_ ]kill|Segmentation fault|slurmstepd: error|srun: error|CANCELLED AT|DUE TO TIME LIMIT|Killed|core dumped|NCCL (error|WARN.*timeout)'

clean() { # one line, no tabs or ANSI codes, at most 300 chars
  sed -e 's/\x1b\[[0-9;]*[A-Za-z]//g' -e "s/$TAB/ /g" | tr -d '\r' | cut -c1-300
}

descendants() { # $1 = pid; prints it and every descendant pid
  ps -e -o pid=,ppid= 2>/dev/null | awk -v root="$1" '
    { parent[$1] = $2; pids[NR] = $1 }
    END {
      keep[root] = 1; changed = 1
      while (changed) { changed = 0
        for (i in pids) { p = pids[i]; if (!(p in keep) && (parent[p] in keep)) { keep[p] = 1; changed = 1 } } }
      for (p in keep) print p
    }'
}

machine_gpus() { # $1 = run id, $2 = pid or -
  command -v nvidia-smi >/dev/null 2>&1 || return 0
  local uuids=""
  if [ "$2" != "-" ]; then
    local tree
    tree=$(descendants "$2" | tr '\n' ' ')
    uuids=$(nvidia-smi --query-compute-apps=pid,gpu_uuid --format=csv,noheader 2>/dev/null |
      awk -F', *' -v tree=" $tree" 'index(tree, " " $1 " ") { print $2 }' | sort -u | tr '\n' ' ')
  fi
  nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,uuid --format=csv,noheader,nounits 2>/dev/null |
    while IFS=, read -r idx name util used total uuid; do
      uuid=$(echo "$uuid" | tr -d ' ')
      if [ -n "$uuids" ] && ! echo " $uuids " | grep -q " $uuid "; then continue; fi
      printf 'GPU\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$NODE" "${idx// /}" "$(echo "$name" | sed 's/^ *//')" \
        "${util// /}" "${used// /}" "${total// /}"
    done
}

while IFS="$TAB" read -r id job pid log; do
  [ -z "$id" ] && continue
  if [ "$job" != "-" ]; then
    if ! command -v squeue >/dev/null 2>&1; then
      printf 'ERR\t%s\tsqueue not found on this host\n' "$id"
    else
      line=$(squeue -h -j "$job" -o '%T|%r|%N|%M|%l' 2>/dev/null | head -1)
      if [ -n "$line" ]; then
        IFS='|' read -r state reason nodelist elapsed limit <<<"$line"
        exit_code="-"
      else
        line=$(sacct -n -P -X -j "$job" -o State,ExitCode,NodeList,Elapsed,Timelimit 2>/dev/null | head -1)
        IFS='|' read -r state exit_code nodelist elapsed limit <<<"$line"
        reason="-"
      fi
      if [ -z "${state:-}" ]; then
        printf 'ERR\t%s\tSlurm job %s not found by squeue or sacct\n' "$id" "$job"
      else
        nodes=""
        if [ -n "${nodelist:-}" ] && [ "$nodelist" != "None assigned" ] && [ "$nodelist" != "(null)" ]; then
          nodes=$(scontrol show hostnames "$nodelist" 2>/dev/null | tr '\n' ' ')
        fi
        printf 'SLURM\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$id" "$state" "${exit_code:--}" "${reason:--}" "$nodes" "${elapsed:--}" "${limit:--}"
      fi
    fi
  elif [ "$pid" != "-" ]; then
    # Plain machine: the process runs here.
    if kill -0 "$pid" 2>/dev/null || [ -d "/proc/$pid" ]; then
      printf 'PID\t%s\talive\n' "$id"
      machine_gpus "$id" "$pid"
    else
      printf 'PID\t%s\tdead\n' "$id"
    fi
  fi
  if [ "$log" != "-" ]; then
    if [ -f "$log" ]; then
      mtime=$(stat -c %Y "$log" 2>/dev/null || stat -f %m "$log" 2>/dev/null || echo "$NOW")
      printf 'LOG\t%s\t%s\n' "$id" "$((NOW - mtime))"
      size=$(stat -c %s "$log" 2>/dev/null || stat -f %z "$log" 2>/dev/null || echo 0)
      printf 'SIZE\t%s\t%s\n' "$id" "$size"
      # Byte offsets in the tail chunk + where the chunk starts = offsets in the file.
      base=$((size > 262144 ? size - 262144 : 0))
      chunk=$(tail -c 262144 "$log" 2>/dev/null | tr '\r' '\n')
      exit_hit=$(printf '%s\n' "$chunk" | grep -b -o 'MLWATCH_EXIT=[0-9][0-9]*' | tail -1)
      if [ -n "$exit_hit" ]; then
        printf 'EXIT\t%s\t%s\t%s\n' "$id" "${exit_hit##*=}" "$((base + ${exit_hit%%:*}))"
      fi
      url=$(printf '%s\n' "$chunk" | grep -oE 'https?://[^ ]+/runs/[A-Za-z0-9]+' | tail -1)
      [ -z "$url" ] && url=$(grep -m1 -oE 'https?://[^ ]+/runs/[A-Za-z0-9]+' "$log" 2>/dev/null | head -1)
      [ -n "$url" ] && printf 'WANDB\t%s\t%s\n' "$id" "$url"
      err=$(printf '%s\n' "$chunk" | grep -b -E "$ERROR_RE" | grep -v 'MLWATCH_EXIT' | tail -1 | clean)
      [ -n "$err" ] && printf 'ERROR\t%s\t%s\t%s\n' "$id" "$((base + ${err%%:*}))" "${err#*:}"
      last=$(printf '%s\n' "$chunk" | grep -v '^[[:space:]]*$' | tail -1 | clean)
      [ -n "$last" ] && printf 'TAIL\t%s\t%s\n' "$id" "$last"
    else
      printf 'ERR\t%s\tlog file not found: %s\n' "$id" "$log"
    fi
  fi
done <<<"$MLW_RUNS"
