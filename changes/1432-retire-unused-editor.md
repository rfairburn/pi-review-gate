- Removed the unused standalone chat-editor construction and theme code from
  `src/host-editor.ts` and corrected comments that still named it as the owner
  of embedded editors. The native editor bridge already provides the editor for
  the `/review-settings` text fields and the question free-text row, so editing,
  question input and keybindings work as before.
