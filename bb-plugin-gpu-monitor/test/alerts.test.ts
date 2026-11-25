import { describe, expect, it } from "vitest";
import { classifyDownReason, emptyAlertState, evaluateAlerts, pauseDownClocks, type AlertState } from "../src/alerts";
import { hostAvailability } from "../src/board";
import type { Reservation } from "../src/reservations";
import type { HostStatus } from "../server";
import { NOW, app, boardOf, clusterHost, gpus, minutesAgo } from "./fixtures";

const MIN = 60_000;
const HOUR = 3600_000;
const ready: AlertState = { ready: true, events: {} };

/** Evaluate at `now` (minutes after NOW) with hosts read one minute earlier. */
function run(hosts: HostStatus[], state: AlertState, minutes = 0, reservations: Reservation[] = []) {
  const now = NOW + minutes * MIN;
  const read = hosts.map((host) => (host.checkedAt === null ? host : { ...host, checkedAt: minutesAgo(1, now) }));
  return evaluateAlerts({
    hosts: read,
    nodes: boardOf(read, { now, reservations }),
    state,
    now,
    downAlertMs: 20 * MIN,
    cooldownMs: 6 * HOUR,
  });
}

const healthy = () => clusterHost("dresden-alpha-egor", [{ node: "i8022", apps: [app()] }]);
const degraded = () => clusterHost("dresden-alpha-egor", [{ node: "i8022", gpus: gpus("i8022", 7), apps: [app()] }]);

describe("degraded node alert", () => {
  it("fires once when a node becomes degraded and names node, holder, alias and what was seen", () => {
    const first = run([degraded()], ready);
    expect(first.telegram).toHaveLength(1);
    expect(first.telegram[0]).toContain("GPU node degraded: i8022");
    expect(first.telegram[0]).toContain("Holder a7r101 (#2390711) on dresden-alpha-egor");
    expect(first.telegram[0]).toContain("Seen: 7 of 8 GPUs visible");
    expect(first.telegram[0]).toContain("Nothing was cancelled.");
    expect(first.threads).toEqual([]);
    // Still degraded on later polls: no stream.
    const second = run([degraded()], first.state, 10);
    expect(second.telegram).toEqual([]);
    expect(run([degraded()], second.state, 24 * 60).telegram).toEqual([]);
  });

  it("holds a node that flaps to the cooldown", () => {
    let result = run([degraded()], ready);
    result = run([healthy()], result.state, 10);
    expect(result.telegram).toEqual([]);
    result = run([degraded()], result.state, 20);
    expect(result.telegram).toEqual([]);
    result = run([healthy()], result.state, 30);
    // Degraded again after the cooldown: a new event.
    result = run([degraded()], result.state, 6 * 60 + 5);
    expect(result.telegram).toHaveLength(1);
  });

  it("also tells the thread that reserved the node, and cancels nothing", () => {
    const reservation: Reservation = { node: "i8022", threadId: "thr_a", note: "", since: minutesAgo(60), expiresAt: minutesAgo(-600), source: "cli" };
    const result = run([degraded()], ready, 0, [reservation]);
    expect(result.telegram[0]).toContain("Reserved by thread thr_a");
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]!.threadId).toBe("thr_a");
    expect(result.threads[0]!.text).toContain("[gpu-monitor] i8022, which this thread reserved, is degraded: 7 of 8 GPUs visible.");
    expect(result.threads[0]!.text).toContain("Nothing was cancelled");
  });

  it("puts several nodes that degrade in one poll into one message", () => {
    const host = clusterHost("dresden-alpha-egor", [
      { node: "i8022", gpus: gpus("i8022", 7) },
      { node: "i8039", gpuError: "Unable to determine the device handle for GPU0000:41:00.0: Unknown Error" },
      { node: "i8015" },
    ]);
    const result = run([host], ready);
    expect(result.telegram).toHaveLength(1);
    expect(result.telegram[0]).toContain("2 GPU nodes degraded");
    expect(result.telegram[0]).toContain("i8039");
    expect(result.telegram[0]).not.toContain("i8015");
  });

  it("says nothing about stale data or a node that could not be read", () => {
    expect(run([{ ...degraded(), stale: true, retryAt: minutesAgo(-5) }], ready).telegram.join()).not.toContain("degraded");
    const unread = clusterHost("dresden-alpha-egor", [{ node: "i8022", gpus: [], apps: null, readError: "connection timed out" }]);
    const result = run([unread], run([degraded()], ready).state, 10);
    expect(result.telegram).toEqual([]);
    // The unread poll did not end the event: no second alert when it reads degraded again.
    expect(run([degraded()], result.state, 20).telegram).toEqual([]);
  });
});

describe("holder end alert", () => {
  const ending = (apps = [app()]) => clusterHost("dresden-alpha-egor", [{ node: "i8015", timeLeft: "5:30:00", apps }]);

  it("fires once when a holder ends within holderWarnHours while GPU processes run", () => {
    const first = run([ending()], ready);
    expect(first.telegram).toHaveLength(1);
    expect(first.telegram[0]).toContain("Holder job ends soon with running processes");
    expect(first.telegram[0]).toContain("a7r101 (#2390711) on dresden-alpha-egor: 5h 29m left");
    expect(first.telegram[0]).toContain("Still running on i8015: egsh587h: python train.py");
    expect(run([ending()], first.state, 10).telegram).toEqual([]);
  });

  it("stays quiet for an idle holder and for one with enough time", () => {
    expect(run([ending([])], ready).telegram).toEqual([]);
    expect(run([clusterHost("dresden-alpha-egor", [{ node: "i8015", timeLeft: "6:30:00", apps: [app()] }])], ready).telegram).toEqual([]);
  });

  it("stays quiet for a job whose whole time limit is shorter than holderWarnHours", () => {
    // 2026-11-24: an eval job (1 h), two trainings (5 h) and a bench job (6 h)
    // each got this alert minutes after they started.
    for (const timeLimit of ["1:00:00", "5:00:00", "6:00:00"]) {
      const host = clusterHost("dresden-alpha-ivan", [{ node: "i8006", timeLeft: "0:36:00", apps: [app()] }]);
      host.jobs[0]!.timeLimit = timeLimit;
      expect(run([host], ready).telegram).toEqual([]);
    }
  });
});

describe("unreachable host alert", () => {
  const up = () => clusterHost("dresden-alpha", [{ node: "i8015" }]);
  const down = (alias = "dresden-alpha", error = "ssh: Could not resolve hostname login2.alpha.hpc.tu-dresden.de: Name or service not known — next attempt after 10:35") =>
    clusterHost(alias, [], { reachable: false, error, retryAt: minutesAgo(-4) });

  it("waits downAlertMinutes, sends one message with the classified reason, then one when the host is back", () => {
    let result = run([down()], ready, 0);
    expect(result.telegram).toEqual([]);
    result = run([down()], result.state, 19);
    expect(result.telegram).toEqual([]);
    result = run([down()], result.state, 21);
    expect(result.telegram).toEqual([
      "🔴 GPU host unreachable for 21m: dresden-alpha\n\nReason (VPN/DNS): ssh: Could not resolve hostname login2.alpha.hpc.tu-dresden.de: Name or service not known",
    ]);
    result = run([down()], result.state, 60);
    expect(result.telegram).toEqual([]);
    result = run([up()], result.state, 90);
    expect(result.telegram).toEqual(["✅ GPU host reachable again: dresden-alpha (after 1h 30m)"]);
    expect(run([up()], result.state, 100).telegram).toEqual([]);
  });

  it("says nothing when the host comes back before the alert", () => {
    let result = run([down()], ready, 0);
    result = run([up()], result.state, 10);
    expect(result.telegram).toEqual([]);
    expect(result.state.events).toEqual({});
  });

  it("groups hosts that go down together into one message", () => {
    const penalty = "ZIH sshd temporarily blocks this source address (PerSourcePenalties, up to 10 min) — retry after 10:35";
    const hosts = [
      { ...down("dresden-alpha", penalty), backgroundOff: "ZIH sshd refused this address" },
      down("dresden-alpha-ivan", penalty),
      down("dresden-capella"),
    ];
    const result = run(hosts, run(hosts, ready, 0).state, 25);
    expect(result.telegram).toHaveLength(1);
    expect(result.telegram[0]).toContain("3 GPU hosts unreachable for 25m");
    expect(result.telegram[0]).toContain("dresden-alpha, dresden-alpha-ivan (penalty): ZIH sshd temporarily blocks this source address (PerSourcePenalties, up to 10 min)");
    expect(result.telegram[0]).toContain("dresden-capella (VPN/DNS)");
    expect(result.telegram[0]).toContain("Background polling is off");
  });

  it("takes hosts that are already down at the first evaluation as known and reports only their recovery", () => {
    const first = run([down()], emptyAlertState(), 0);
    expect(first.telegram).toEqual([]);
    expect(run([down()], first.state, 60).telegram).toEqual([]);
    expect(run([up()], first.state, 90).telegram).toEqual(["✅ GPU host reachable again: dresden-alpha"]);
  });

  it("limits a flapping host to one down alert per cooldown", () => {
    let result = run([down()], ready, 0);
    result = run([down()], result.state, 21);
    result = run([up()], result.state, 30);
    expect(result.telegram).toHaveLength(1);
    result = run([down()], result.state, 40);
    result = run([down()], result.state, 65);
    expect(result.telegram).toEqual([]);
    // Back up without an alert for this outage: no recovery message either.
    expect(run([up()], result.state, 70).telegram).toEqual([]);
  });

  it("does not count the time this computer slept", () => {
    let result = run([down()], ready, 0);
    // Asleep from minute 5 to minute 485; the first evaluation after the wake.
    const woken = pauseDownClocks(result.state, 480 * MIN);
    result = run([down()], woken, 486);
    expect(result.telegram).toEqual([]);
    result = run([down()], result.state, 501);
    expect(result.telegram).toHaveLength(1);
    expect(result.telegram[0]).toContain("unreachable for 21m");
    // An alert that already went out, and a host known down from the start, keep their clocks.
    expect(pauseDownClocks(result.state, HOUR)).toEqual(result.state);
    const baseline = run([down()], emptyAlertState(), 0).state;
    expect(pauseDownClocks(baseline, HOUR)).toEqual(baseline);
  });

  it("keeps the state when the poll was interrupted on this computer", () => {
    let result = run([down()], ready, 0);
    const local = { ...up(), stale: true, retryAt: null, error: "Connection lost while this computer was asleep or offline — reconnecting on the next poll" };
    result = run([local], result.state, 10);
    result = run([down()], result.state, 21);
    expect(result.telegram).toHaveLength(1);
  });

  it("classifies availability and reasons", () => {
    expect(hostAvailability(up())).toBe("up");
    expect(hostAvailability(down())).toBe("down");
    expect(hostAvailability({ ...up(), stale: true, retryAt: minutesAgo(-5) })).toBe("down");
    expect(hostAvailability({ ...up(), stale: true, retryAt: null })).toBe("unknown");
    expect(hostAvailability(clusterHost("new", [], { reachable: false, checkedAt: null }))).toBe("unknown");
    const hung = "squeue: no answer from the Slurm controller in 40 s (slurmctld is down or overloaded)";
    expect(hostAvailability({ ...up(), error: hung })).toBe("down");
    expect(hostAvailability({ ...up(), error: `${hung} — jobs listed from sacct` })).toBe("up");

    expect(classifyDownReason(hung)).toBe("hung controller");
    expect(classifyDownReason("ZIH sshd temporarily blocks this source address (PerSourcePenalties, up to 10 min)")).toBe("penalty");
    expect(classifyDownReason("Host key verification failed.")).toBe("host key");
    expect(classifyDownReason("The system is in maintenance until Monday. Connection closed")).toBe("maintenance");
    expect(classifyDownReason("ssh: connect to host login2 port 22: Network is unreachable")).toBe("VPN/DNS");
    expect(classifyDownReason("connection timed out at step: Connecting to login2")).toBe("VPN/DNS");
    expect(classifyDownReason("login as x hangs after the key is offered (ZIH cannot read this account's home)")).toBe("login hang");
    expect(classifyDownReason('Authenticated to login2 ([172.24.68.47]:22) using "publickey".')).toBe("closed after login");
    expect(classifyDownReason("u@login2: Permission denied (publickey,gssapi-keyex).")).toBe("key refused");
    expect(classifyDownReason("login as u refused: the server does not accept this account's key (Permission denied)")).toBe(
      "key refused",
    );
    expect(classifyDownReason("bash: /x: Permission denied")).toBe("other");
    expect(classifyDownReason(null)).toBe("other");
  });
});

describe("alert state", () => {
  it("forgets events of nodes that left the board once the cooldown has passed", () => {
    const first = run([degraded()], ready);
    expect(Object.keys(first.state.events)).toContain("degraded:dresden-alpha-egor/i8022");
    const gone = run([clusterHost("dresden-alpha-egor", [])], first.state, 30);
    expect(gone.state.events["degraded:dresden-alpha-egor/i8022"]).toMatchObject({ active: false });
    expect(run([clusterHost("dresden-alpha-egor", [])], gone.state, 7 * 60).state.events).toEqual({});
  });
});
