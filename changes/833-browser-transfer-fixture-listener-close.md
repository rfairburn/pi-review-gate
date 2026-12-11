- Close the live browser file-transfer fixture's HTTP listener even when browser
  shutdown fails, so the failure is reported without hanging the test file.

  Fixture cleanup still reports a browser shutdown failure and leaves the
  workspace alone when shutdown is unconfirmed. If closing the fixture listener
  also fails, the test reports both errors. Browser ownership checks, transfer
  assertions, and deadlines are unchanged.
