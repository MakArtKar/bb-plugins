#!/usr/bin/env python3
"""Reads the user's own list of upcoming Luma registrations and stores it in Events.

Luma shows a signed-in user their events at luma.com/home. This script opens
an automation tab in the bb desktop browser of the user's computer (it has the
user's Luma sign-in), asks Luma for that list from inside the page, closes the
tab, and passes the list to `bb events reg-sync --site luma`. Events the user
registered for by hand then show their status on the Events page.

It only reads. It changes nothing on Luma.

Usage: python3 luma-registrations.py [--machine <host id or name>] [--dry-run]
Run it inside a bb thread, or pass --thread <id>: a browser session belongs to a thread.
Exit code 0 also when the computer or the browser is not reachable: the
message says so, and the next run tries again.
"""
import argparse
import json
import os
import subprocess
import sys

BB = os.environ.get("BB_CLI") or "bb"

# Runs in the page, so the request carries the user's Luma sign-in.
PAGE_SCRIPT = r"""
const p = await browser.getPage('events-luma');
await p.goto('https://luma.com/home', {waitUntil: 'domcontentloaded'});
const result = await p.evaluate(async () => {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 6; page++) {
    const url = 'https://api.luma.com/home/get-events?period=future&pagination_limit=50' + (cursor ? '&pagination_cursor=' + encodeURIComponent(cursor) : '');
    const response = await fetch(url, {credentials: 'include'});
    if (response.status !== 200) return {error: 'HTTP ' + response.status};
    const body = await response.json();
    for (const entry of body.entries || []) {
      const event = entry.event || {};
      const geo = event.geo_address_info || {};
      const guest = entry.guest_info || {};
      out.push({
        api_id: event.api_id, slug: event.url, name: event.name, start_at: event.start_at, end_at: event.end_at,
        timezone: event.timezone, location_type: event.location_type, city: geo.city, country_code: geo.country_code,
        coordinate: event.coordinate, calendar: (entry.calendar || {}).name, calendar_id: (entry.calendar || {}).api_id, hosts: (entry.hosts || []).map((h) => h.name).slice(0, 1),
        is_free: (entry.ticket_info || {}).is_free, approval: guest.approval_status || null, hosting: Boolean(entry.host_info || entry.manager_info),
      });
    }
    if (!body.has_more || !body.next_cursor) break;
    cursor = body.next_cursor;
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  return {events: out};
});
console.log('EVENTS_JSON ' + JSON.stringify(result));
"""

# Luma's words for a guest's state → the words of `bb events reg`.
STATUS = {"approved": "registered", "pending_approval": "pending", "waitlist": "waitlist", "declined": "declined"}


def run(args, timeout=150):
    try:
        done = subprocess.run([BB, *args], capture_output=True, text=True, timeout=timeout)
        return done.returncode, done.stdout, done.stderr
    except Exception as error:  # a timeout or a missing binary
        return 1, "", f"{type(error).__name__}: {error}"


def bb_json(args, timeout=150):
    code, out, err = run([*args, "--json"], timeout)
    try:
        return code, json.loads(out)
    except ValueError:
        return code or 1, {"error": {"message": (err or out).strip()[-300:]}}


def desktop_browsers(machine):
    """(host id, browser instance id) of every reachable bb desktop browser, the wanted machine first."""
    code, hosts = bb_json(["host", "list"])
    rows = hosts if isinstance(hosts, list) else hosts.get("hosts", []) if isinstance(hosts, dict) else []
    found = []
    for host in rows:
        if machine and machine not in (host.get("id"), host.get("name")):
            continue
        if host.get("status") not in (None, "connected"):
            continue
        code, body = bb_json(["browser", "instances", "--host", host["id"]], timeout=40)
        for instance in body.get("instances", []) if code == 0 and isinstance(body, dict) else []:
            found.append((host["id"], instance["instanceId"]))
    return found


def to_registration(item):
    status = STATUS.get(item.get("approval") or "")
    if not status or item.get("hosting") or not (item.get("api_id") and item.get("slug") and item.get("name") and item.get("start_at")):
        return None
    coordinate = item.get("coordinate") or {}
    online = item.get("location_type") != "offline"
    calendar = item.get("calendar")
    host = calendar if calendar and calendar != "Personal" else (item.get("hosts") or [None])[0]
    registration = {
        "key": f"luma:{item['api_id']}",
        "url": f"https://luma.com/{item['slug']}",
        "title": item["name"].strip()[:240],
        "start": item["start_at"],
        "end": item.get("end_at"),
        "tz": item.get("timezone"),
        "city": item.get("city"),
        "country": item.get("country_code"),
        "lat": coordinate.get("latitude"),
        "lon": coordinate.get("longitude"),
        "online": online,
        "host": host[:120] if host else None,
        "free": item.get("is_free"),
        "calendarId": item.get("calendar_id") if calendar and calendar != "Personal" else None,
        "calendarName": calendar[:120] if calendar and calendar != "Personal" and item.get("calendar_id") else None,
        "status": status,
    }
    return {key: value for key, value in registration.items() if value is not None}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--machine", help="Host id or name of the computer whose bb browser has the Luma sign-in (default: the first one with a desktop browser)")
    parser.add_argument("--thread", help="Thread the browser session belongs to (default: the current thread)")
    parser.add_argument("--dry-run", action="store_true", help="Print the list, store nothing")
    options = parser.parse_args()
    thread = ["--thread", options.thread] if options.thread else []

    browsers = desktop_browsers(options.machine)
    if not browsers:
        print("Registrations not checked: no computer with an open bb desktop browser is reachable. The next run tries again.")
        return 0
    host, instance = browsers[0]
    code, session = bb_json(["browser-automation", "open", "--backend", "desktop", "--machine", host, "--desktop", instance, *thread])
    if code != 0 or not session.get("id"):
        print(f"Registrations not checked: the browser on {host} did not open ({(session.get('error') or {}).get('message', 'unknown error')}).")
        return 0
    try:
        code, result = bb_json(["browser-automation", "run", session["id"], "--timeout", "90s", "--script", PAGE_SCRIPT])
    finally:
        run(["browser-automation", "close", session["id"], "--json"], timeout=60)
    text = result.get("text") or ""
    line = next((row for row in text.splitlines() if row.startswith("EVENTS_JSON ")), None)
    if code != 0 or line is None:
        print(f"Registrations not checked: the Luma page did not answer ({(result.get('error') or {}).get('message') or text[-200:] or 'no output'}).")
        return 0
    payload = json.loads(line[len("EVENTS_JSON "):])
    if payload.get("error"):
        hint = " Sign in to luma.com in the bb browser on that computer." if payload["error"] in ("HTTP 401", "HTTP 403", "HTTP 400") else ""
        print(f"Registrations not checked: Luma answered {payload['error']}.{hint}")
        return 0
    registrations = [entry for entry in map(to_registration, payload.get("events", [])) if entry]
    if options.dry_run:
        for entry in registrations:
            print(f"{entry['start'][:16]}  {entry['status']:<10}  {entry['title'][:60]}  {entry['url']}")
        print(f"{len(registrations)} registrations (dry run, nothing stored).")
        return 0
    code, out, err = run(["events", "reg-sync", "--site", "luma", "--data", json.dumps(registrations, ensure_ascii=False)])
    print((out or err).strip())
    return 0 if code == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
