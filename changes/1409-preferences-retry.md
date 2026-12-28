- Fixed Network settings refusing every retry after a first save failed partway,
  until the leftover `peer-preferences` directory was removed. Trying again now
  saves into the directory the host already created and protected. A directory
  that was replaced, linked, no longer private, or never confirmed as protected
  is still refused.
