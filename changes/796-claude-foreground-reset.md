- Reset Claude's root foreground status through one shared helper.

  Turn failures, unobserved turn ends, unreadable payloads, unseen root work,
  and full observation resets now clear the same five fields in one place.
  Reported status is unchanged: a `Stop` during an observed running turn still
  keeps the foreground, and tool state is cleared in the same order as before.
