#!/usr/bin/env node
/**
 * The proofs page is public. A real person's name next to an amount on the open internet is a
 * privacy decision, not a design detail, so the default is anonymous and a name is opt-in.
 *
 * These checks pin the mapping only. They do not need a database.
 */
import { proofDisplay } from "../_worker.js";

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
  if (!ok) failed++;
};

check("no consent, full name on file -> no name shown", proofDisplay("Ahmed Mohamed Ali", 0), null);
check("no consent, NULL opt_in -> no name shown", proofDisplay("Ahmed Mohamed Ali", null), null);
check("consent -> first name and one initial", proofDisplay("Ahmed Mohamed Ali", 1), "Ahmed M.");
check("consent, single name -> first name only", proofDisplay("Ahmed", 1), "Ahmed");
check("consent, empty name -> no name shown", proofDisplay("", 1), null);
check("consent, whitespace name -> no name shown", proofDisplay("   ", 1), null);
check("never the full name", proofDisplay("Ahmed Mohamed Ali", 1).split(" ").length, 2);

console.log(failed ? `\n${failed} check(s) failed` : "\nproofs name mapping: all checks pass");
process.exit(failed ? 1 : 0);
