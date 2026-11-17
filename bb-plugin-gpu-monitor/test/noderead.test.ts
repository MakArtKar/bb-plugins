import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NODE_QUERY, nodeQuery, parseGpuApps, parseSmi } from "../src/noderead";

/** Temporary directories with a fake nvidia-smi; removed after the tests. */
const scratch: string[] = [];
const scratchDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

// The node command and procs.py run on Linux compute nodes (/proc, coreutils timeout).
const onLinux = process.platform === "linux";
const row = (index: number) => `${index}, NVIDIA A100-SXM4-40GB, 0, 4, 40960`;
const output = (lines: string[], code = 0) => ["Loading module xyz", "SMIBEGIN", ...lines, `SMI\t${code}`, "MNT\ti8015\t/data/horse\tlustre\tok\t3\t1 2\t/data/horse"].join("\n");

describe("nvidia-smi section of a node's output", () => {
  it("is clean when every line is a GPU row", () => {
    expect(parseSmi(output([0, 1, 2, 3].map(row)))).toEqual({ ran: true, error: null });
  });

  it("reports nvidia-smi's error text and ignores what the login shell printed before", () => {
    const smi = parseSmi(output(["Unable to determine the device handle for GPU0000:41:00.0: Unknown Error", row(0), row(1)]));
    expect(smi).toEqual({ ran: true, error: "Unable to determine the device handle for GPU0000:41:00.0: Unknown Error" });
  });

  it("reports GPU rows with error values", () => {
    const smi = parseSmi(output([row(0), "1, NVIDIA A100-SXM4-40GB, [Unknown Error], [Unknown Error], 40960", "2, NVIDIA A100-SXM4-40GB, ERR!, 4, 40960"]));
    expect(smi.error).toBe("GPU 1: [Unknown Error], [Unknown Error]; GPU 2: ERR!");
    // "[N/A]" is a value that the GPU does not report, not a fault.
    expect(parseSmi(output(["0, NVIDIA A100-SXM4-40GB, [N/A], 4, 40960"])).error).toBeNull();
  });

  it("reports a failed nvidia-smi that printed nothing", () => {
    expect(parseSmi(output([], 9))).toEqual({ ran: true, error: "exit code 9" });
    expect(parseSmi(output(["NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver."], 9)).error).toBe(
      "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.",
    );
  });

  it("did not run when a marker is missing: the ssh hop failed or was cut, which says nothing about the GPUs", () => {
    expect(parseSmi("")).toEqual({ ran: false, error: null });
    // A slow login used up the ssh time limit while a healthy nvidia-smi was still running.
    expect(parseSmi("SMIBEGIN\n0, A100, 0, 4, 40960\n")).toEqual({ ran: false, error: null });
  });

  it("reports an nvidia-smi that the node had to stop at its time limit", () => {
    expect(parseSmi(output([], 124))).toEqual({ ran: true, error: "no answer within its time limit (nvidia-smi hangs)" });
    expect(parseSmi(output([row(0)], 137)).error).toBe("no answer within its time limit (nvidia-smi hangs)");
  });

  it.skipIf(!onLinux)("is produced by the node command: markers, stderr, the exit code and the time limit of nvidia-smi", () => {
    const dir = scratchDir("gpumon-smi-");
    const fake = (script: string, query = NODE_QUERY) => {
      writeFileSync(join(dir, "nvidia-smi"), `#!/bin/sh\n${script}\n`);
      chmodSync(join(dir, "nvidia-smi"), 0o755);
      return execFileSync("sh", ["-c", query], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    };
    const healthy = fake(`echo "${row(0)}"; echo "${row(1)}"`);
    expect(healthy).toBe(`SMIBEGIN\n${row(0)}\n${row(1)}\nSMI\t0\n`);
    expect(parseSmi(healthy)).toEqual({ ran: true, error: null });
    const broken = fake(`echo "${row(0)}"; echo "Unable to determine the device handle for GPU0000:41:00.0: Unknown Error" >&2; exit 15`);
    expect(parseSmi(broken)).toEqual({ ran: true, error: "Unable to determine the device handle for GPU0000:41:00.0: Unknown Error" });
    expect(parseSmi(fake("exit 9"))).toEqual({ ran: true, error: "exit code 9" });
    // A hanging nvidia-smi is stopped on the node after its limit (1 s here, 20 s in the plugin).
    expect(NODE_QUERY).toContain("timeout -k 2 20 nvidia-smi");
    const hung = fake(`echo "${row(0)}"; sleep 30`, nodeQuery(1));
    expect(parseSmi(hung)).toEqual({ ran: true, error: "no answer within its time limit (nvidia-smi hangs)" });
  });
});

describe("GPU process list of a node", () => {
  it("reads owners and marks the account's own processes", () => {
    const stdout = [
      "PROC\t2390711\textern\t0\t1\t4242\t60\t30000\t0\t/ws\tpython train.py",
      "GPUAPP\t4242\tegsh587h\t1\t30000\t2390711\tpython train.py --lr 1e-4",
      "GPUAPP\t999\t?\t0\t512\t-\t",
      "GPUAPPS\tok",
    ].join("\n");
    expect(parseGpuApps(stdout).apps).toEqual([
      { pid: 4242, user: "egsh587h", mine: true, gpuMiB: 30000, jobId: "2390711", command: "python train.py --lr 1e-4" },
      { pid: 999, user: "?", mine: false, gpuMiB: 512, jobId: null, command: "" },
    ]);
  });

  it("is an empty list only when nvidia-smi confirmed it, and says why otherwise", () => {
    expect(parseGpuApps("GPUAPPS\tok\t\n")).toEqual({ apps: [], error: null });
    expect(parseGpuApps("GPUAPP\t1\troot\t0\t5\t-\tx\nGPUAPPS\terror\tnvidia-smi exit code 9 Failed to initialize NVML\n")).toEqual({
      apps: null,
      error: "nvidia-smi exit code 9 Failed to initialize NVML",
    });
    expect(parseGpuApps("GPUAPPS\terror\n")).toEqual({ apps: null, error: "nvidia-smi did not list the processes" });
    expect(parseGpuApps("PROC\t1\tbatch\t0\t1\t5\t60\t0\t0\t/\tsleep 7d\n")).toEqual({ apps: null, error: "the process scan did not finish" });
  });
});

describe("procs.py", () => {
  /** Run procs.py with a fake nvidia-smi that lists the given compute apps. */
  function runProcs(apps: string, code = 0): string {
    const dir = scratchDir("gpumon-procs-");
    const smi = join(dir, "nvidia-smi");
    writeFileSync(smi, `#!/bin/sh\nprintf '%s' '${apps}'\nexit ${code}\n`);
    chmodSync(smi, 0o755);
    return execFileSync("python3", [fileURLToPath(new URL("../procs.py", import.meta.url))], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  }
  const me = userInfo();

  it.skipIf(!onLinux)("lists GPU processes of every user with their owner", () => {
    // This test process, PID 1 (root), and a PID that cannot exist.
    const stdout = runProcs(`${process.pid}, 1234\n1, 56\n4194999, [N/A]\n`);
    const { apps, error } = parseGpuApps(stdout);
    expect(error).toBeNull();
    expect(apps).not.toBeNull();
    expect(apps!.find((entry) => entry.pid === process.pid)).toMatchObject({ user: me.username, mine: true, gpuMiB: 1234 });
    expect(apps!.find((entry) => entry.pid === process.pid)!.command).toContain("node");
    expect(apps!.find((entry) => entry.pid === 1)).toMatchObject({ mine: me.uid === 0, gpuMiB: 56 });
    expect(apps!.find((entry) => entry.pid === 4194999)).toEqual({ pid: 4194999, user: "?", mine: false, gpuMiB: 0, jobId: null, command: "" });
  });

  it.skipIf(!onLinux)("confirms an empty list, and says why it cannot confirm a failed nvidia-smi", () => {
    expect(parseGpuApps(runProcs(""))).toEqual({ apps: [], error: null });
    expect(parseGpuApps(runProcs("Failed to initialize NVML: Driver/library version mismatch", 9))).toEqual({
      apps: null,
      error: "nvidia-smi exit code 9 Failed to initialize NVML: Driver/library version mismatch",
    });
  });

  it("uses no subprocess argument that Python 3.6 lacks", () => {
    const source = readFileSync(fileURLToPath(new URL("../procs.py", import.meta.url)), "utf8");
    expect(source).not.toMatch(/capture_output|text=True/);
  });
});
