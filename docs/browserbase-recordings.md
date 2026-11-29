# Browserbase recordings

Browserbase removed its rrweb Recording API. Recorded runs now use the
[Recording Downloads API](https://docs.browserbase.com/platform/browser/observability/recording-downloads)
to save standalone MP4s. The locked `@browserbasehq/sdk` 2.25.0 already supports
this API; no dependency update is required.

After release, the provider waits for the session to end, requests assembly once,
then polls every three seconds until all recorded tabs are complete. Waiting for
release completion and assembly share a two-minute deadline, starting after the
release request. The completed MP4s share a separate 30-second transfer deadline.
API errors, failed
assembly, missing pages or URLs, and empty or non-MP4 downloads fail the run.
Pending assembly is never returned as a successful recording.
Downloaded files must have complete MP4 boxes, a declared video track with a
sample description, and nonempty media data. This checks the container structure;
video decoding is verified separately when gathering real-session evidence.

Single-tab recordings are saved as `YYYY-MM-DD.mp4`. Multi-tab recordings save
every tab as `YYYY-MM-DD.page-<pageId>.mp4`. Each Browserbase session gets its own
`<sessionId>/` subdirectory under the existing recording directory, so same-day
reruns cannot leave tabs from a previous session mixed into the new recording.
The files contain video, replacing the old `.rrweb.json` DOM-event export.

The download API returns signed URLs on standard Browserbase projects. BYOS
projects omit them and require direct bucket access, which this provider does
not implement; a completed response without a URL fails explicitly.

Keep `DEBUG` unset when collecting or sharing diagnostics. SDK 2.25 debug logging
prints full API responses, including private signed download URLs.
