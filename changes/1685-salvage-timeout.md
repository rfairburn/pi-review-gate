- Reject incomplete Git output when a salvage command times out just as Git
  exits. A lost file listing no longer looks like a deletion, and a lost
  source check no longer credits pre-existing commits to the worker.
