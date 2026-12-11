- Create the two native Windows launcher venv fixtures with a discovered
  supported Python interpreter instead of the ambient `python`.

  The shared-DDGS `before` hook and
  `native helper repairs an invalid cached venv by installing the pinned wheel`
  each created a real venv by handing a quoted `python -I -m venv` command line
  to a shell, which assumes the ambient `python` is a real interpreter. On a
  Windows host where `python` and `python3` are the Microsoft Store execution
  aliases, which exit 9009 for real arguments, that assumption is what fails:
  the shared hook fails and every test in the file reports the same
  `python -m venv must work on native Windows` assertion, so one fixture setup
  error hides the whole suite. Each fixture now resolves its interpreter
  through the product's own candidate inventory, `__test.pythonInterpreters`
  from `scripts/prepare-application.cjs`, probed in product order `python3`,
  then `python`, then `py -3` on Windows with the same isolated-mode
  `import sys` probe, and then creates its venv with that one proven
  interpreter and its exact destination passed as argv with no shell. A Windows
  fixture also asserts the inventory it probed is exactly that product order.
  Discovery does not retry a failed venv creation with a different interpreter:
  the interpreter that imports cleanly is the interpreter asked to create the
  venv. A failed probe chain reports the candidate inventory and each probe's
  exit status or error, and a failed venv creation reports the executable, the
  full argv including the destination, the spawn error when the process never
  started, otherwise the exit status and signal, and stderr.

  The pinned `ddgs` version, the real pip install of the pinned wheel, the
  isolated-mode check on the provisioned venv python, the invalid cached venv
  and its repair, the helper's own product interpreter selection including its
  no-interpreter refusal and the failing-venv status propagation, the simulated
  and POSIX coverage and their skips, fixture isolation, and the `after` hook
  teardown are unchanged. No product code, installed interpreter, machine or
  user PATH, execution alias, or pip configuration is changed.
