- Let the host exit as soon as a stopped background job has settled. Each stop
  left a four-second forced-stop timer running after the job was gone, so
  closing a session right after a stop could wait for it. A process that ignores
  the stop, or that outlives the job's shell, is still forced out as before.
