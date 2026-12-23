import { tmpdir } from "node:os";
import { relative, resolve, sep } from "node:path";

/**
 * Checks a folder given on the command line. Miro writes its state, logs and reports
 * there, so it must be inside the project it is run from (or the system's temp folder): a wrong or
 * injected value can't make it write anywhere else on the machine. A project folder stays relative,
 * so reports and messages show the short path.
 */
export function workFolder(value: string, option: string, project = process.cwd()): string {
  const root = resolve(project);
  const temp = resolve(tmpdir());
  const folder = resolve(root, value);
  if (folder.startsWith(root + sep)) return relative(root, folder);
  if (folder.startsWith(temp + sep)) return folder;
  throw new Error(`--${option} must be a folder inside ${root}, not "${value}"`);
}
