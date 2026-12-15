// Keep dependency-free signer boundary cases in the normal compiled test suite.
// The two mock build-tools CLI cases are declared in this wrapper with their
// exact literal titles, because .github/windows-test-coverage.json binds the
// required native Windows cases to the literal `test(...)` titles declared in
// this file. The case module exports the unchanged assertion callbacks and
// declares these two cases itself only when run directly, so each case is
// registered exactly once here on every platform. Requiring the module still
// contributes all of the file's other cases unchanged.
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { projectRoot } from "./helpers/release-scripts";

const cases = require(join(projectRoot(), "tests", "release-android.cases.cjs")) as {
  cliToolStageFailures: (t: TestContext) => void;
  cliSignSuccess: (t: TestContext) => void;
};

test("CLI tool-stage failures publish their static stage code and never echo tool output", cases.cliToolStageFailures);
test("CLI sign success publishes no annotation and still produces exactly the three public assets", cases.cliSignSuccess);
