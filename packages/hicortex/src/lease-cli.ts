/**
 * lease-cli — the HIDDEN `lease` alias over the license family (#688 step 4,
 * PR N). The family's runner lives in license-cli.ts; `lease import`,
 * `lease show` and `lease check-in` keep working over the SAME runner, and
 * the word itself appears in no help text and in no command output. This
 * module stays (rather than being deleted) so the guard family's scan keeps
 * covering the file that owns the alias, and so any importer of the old names
 * keeps compiling.
 */

export { runLicenseCommand as runLeaseCommand, LicenseCliError as LeaseCliError } from "./license-cli.js";
