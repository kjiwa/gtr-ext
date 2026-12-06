# Changelog

## 1.3.0

- Seal requires the file count Google Takeout lists, reports success or failure in a notification, and says why it refuses.
- Remove from list keeps the record of an earlier seal.
- The SAS must grant write (`w`); create (`c`) alone is rejected.
- The shared secret needs at least 43 letters, digits, `-` or `_`.
- An archived blob that cannot be overwritten is reported plainly and not retried.
- The switch can be turned off while setup is invalid.
- Opening the popup marks copies lost with a stopped worker as interrupted.
- The popup and settings page report storage errors with Retry.
- The SAS field is masked; failure messages use plain words and end with the next step.

## 1.2.0

- Seal an export: once its files are copied, upload a manifest of their names and sizes to `manifests/`.
- Clear finished keeps the entries of exports that are not sealed.

## 1.1.0

- Access tier setting: upload straight to Hot, Cool, or Archive instead of the account default.

## 1.0.0

- Cross-browser extension for Chrome, Chromium, Edge, Brave, and Firefox.
- Sealed tickets, matching the gtr-proxy ticket format.
