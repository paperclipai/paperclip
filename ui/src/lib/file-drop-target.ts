/** Explicit upload surfaces take priority over the composer drop fallback. */
export const FILE_DROP_TARGET_ATTRIBUTE = "data-file-drop-target";
export const FILE_DROP_TARGET_SELECTOR = `[${FILE_DROP_TARGET_ATTRIBUTE}]`;

/** Marks a pane container that scopes composer file-drop targeting and its overlay. */
export const COMPOSER_DROP_PANE_ATTRIBUTE = "data-composer-drop-pane";
export const COMPOSER_DROP_PANE_SELECTOR = `[${COMPOSER_DROP_PANE_ATTRIBUTE}]`;
