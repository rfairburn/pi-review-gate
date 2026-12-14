- Retry brief Windows file contention when replacing subtask state. If a
  steer was acknowledged or another action committed but saving its outcome
  failed, report the effect and a durability warning so callers don't repeat it.
