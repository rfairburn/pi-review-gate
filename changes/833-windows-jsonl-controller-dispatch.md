- Launch the one-shot and native event-sink fixtures through host Node on
  Windows so the JSONL executors reach real dispatch and landing. Await
  controller shutdown before removing one-shot roots to avoid racing an
  active child. POSIX keeps the direct shebang launch.
