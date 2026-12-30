- Derive required Android content-frame keys from the allowed-key table.

  The reader listed every frame's keys twice, once as allowed and once as
  required. Required keys now come from the allowed keys, leaving out only
  `type`, which is read first, and the two optional keys: `subscriptionId` on
  `error` and `inputSource` on `content_begin`. Accepted and refused frames are
  unchanged.
