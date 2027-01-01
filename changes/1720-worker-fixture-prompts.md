- Make worker and lifecycle test executors wait for prompt delivery before doing
  their work so an early exit cannot cause an unintended recovery attempt.
