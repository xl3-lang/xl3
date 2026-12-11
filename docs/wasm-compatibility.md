# WASM backend compatibility

The JavaScript engine defines the reference source/output behavior.
Loading a WASM package successfully does not establish that it implements
that behavior: `xl3-wasm@0.2.1`, for example, can return an incorrect
filtered aggregate without throwing ([#149](https://github.com/xl3-lang/xl3/issues/149)).

The JS bridge therefore requires a callable `xl3Compatibility()` export
returning exactly `xl3-source-output/1`, as well as callable `convert`,
`preview`, and `readTemplateInputs` exports. A missing, throwing, or
different declaration makes a backend ineligible:

| API | Ineligible backend installed |
| --- | --- |
| `convert(..., { engine: 'auto' })` | Run the JS engine. |
| `preview(..., { engine: 'auto' })` | Run JS, as before, including its warnings. |
| `readTemplateInputs(..., { engine: 'auto' })` | Read inputs with JS. |
| These APIs with `engine: 'wasm'` | Reject with a compatibility diagnostic. |
| `getEngineInfo()` | Report `backend: 'js'`. |

Unversioned packages, including the tested `xl3-wasm@0.2.1` artifact, do
not qualify. Installing that version does not enable acceleration. The
package smoke test installs it in an isolated consumer and verifies JS
fallback, explicit rejection, filtered totals, and the empty-output corpus.

## Backend release qualification

The profile is a declaration by a backend release, not a runtime proof of
correctness and not a package-version comparison. Before publishing an
artifact that declares it, maintainers must run that actual artifact
against the current source/output conformance corpus and compare its
successful outputs with the reference engine. In particular, qualification
must cover filtered aggregates, grouping, source cache types, numeric
validity, and empty-sheet/file behavior. Unsupported templates must fail
instead of returning a successful but incorrect output. Auto mode can then
fall back to JS on those failures; explicit WASM returns the failure.

The profile does not expand the bridge's existing preview surface or
resolve its separate parity work ([#153](https://github.com/xl3-lang/xl3/issues/153)).
It does not override feature guards: a template containing `__render__`
still requires JS, and JSON sources still require JS. `getEngineInfo()`
reports eligibility rather than which backend handled a particular call.
