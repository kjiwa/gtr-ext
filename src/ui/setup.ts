import { type ConfigProblems } from "../config";

const ORDER = ["proxyBase", "secret", "sasUrl"] as const;

// A switch that is on stays operable, so broken setup can still be turned off.
export function switchLocked(enabled: boolean, ready: boolean): boolean {
  return !ready && !enabled;
}

export function firstProblem(problems: ConfigProblems): string | undefined {
  for (const key of ORDER) {
    const problem = problems[key];
    if (problem) {
      return problem;
    }
  }
  return undefined;
}
