# Editing documentation

Use bounded edits for existing documentation. Replace a whole file only when that replacement is intentional.
When restoring a file from a Windows-mounted copy, check its Git file mode before committing.

## UI typography

Do not hard-code font families, sizes, weights, or line heights in UI code. Components use typography tokens for the UI, terminal, chat, and code font roles and the shared size scale. Resolve those tokens from user settings or configuration, including the user-configured monospace font; do not assume Consolas or CaskaydiaCove. Keep named defaults in one central settings or theme definition that the user can override.

The typography task owns the lint or test that catches literal font values and text sizes outside that definition.
