// Argument parsing for the node board commands of `bb gpu-monitor`.

/** Options a command accepts: "value" takes an argument, "flag" does not. */
export type OptionSpec = Record<string, "value" | "flag">;
export type ParsedArgs = { positionals: string[]; values: Record<string, string>; flags: Set<string> };

/** Parse `--name value`, `--name=value` and `--flag`. Returns an error message for a bad argument. */
export function parseArgs(argv: string[], spec: OptionSpec): ParsedArgs | string {
  const parsed: ParsedArgs = { positionals: [], values: {}, flags: new Set() };
  const known = Object.keys(spec)
    .map((name) => `--${name}`)
    .join(", ");
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--") || arg === "--") {
      parsed.positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = arg.slice(2, equals === -1 ? undefined : equals);
    const kind = spec[name];
    if (kind === undefined) return `unknown option --${name} (options: ${known})`;
    if (kind === "flag") {
      if (equals !== -1) return `--${name} takes no value`;
      parsed.flags.add(name);
      continue;
    }
    const value = equals === -1 ? argv[(index += 1)] : arg.slice(equals + 1);
    if (value === undefined || (equals === -1 && value.startsWith("--"))) return `--${name} needs a value`;
    parsed.values[name] = value;
  }
  return parsed;
}

/** A number option within [min, max]; `fallback` when absent. Returns an error message when it is not one. */
export function numberOption(
  args: ParsedArgs,
  name: string,
  rule: { fallback: number | null; min: number; max: number; integer?: boolean },
): number | null | string {
  const raw = args.values[name];
  if (raw === undefined) return rule.fallback;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value < rule.min || value > rule.max || (rule.integer && !Number.isInteger(value))) {
    return `--${name} must be ${rule.integer ? "a whole number" : "a number"} from ${rule.min} to ${rule.max}`;
  }
  return value;
}
